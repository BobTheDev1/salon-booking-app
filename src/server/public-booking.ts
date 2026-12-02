import { Hono } from "hono";
import { z } from "@hono/zod-openapi";
import salon from "../salon.json";
import type { AuthEnv } from "./auth.js";
import { toMinutes } from "./scheduling.js";

type BookingEnv = AuthEnv & { Bindings: AuthEnv["Bindings"] & { SALON_TIME_ZONE?: string } };

const dateField = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
});
const bookingFields = z.object({
  serviceId: z.number().int().positive(),
  date: dateField,
  time: z.string().regex(/^\d{2}:\d{2}$/),
  name: z.string().trim().min(1).max(120),
  email: z.string().trim().email().max(254),
  requestId: z.string().uuid(),
});
const weekday = new Intl.DateTimeFormat("en-US", { weekday: "long", timeZone: "UTC" });

function bookingClock(timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts();
  const part = (name: string) => parts.find(({ type }) => type === name)?.value;
  return { date: `${part("year")}-${part("month")}-${part("day")}`, minute: Number(part("hour")) * 60 + Number(part("minute")) };
}

function openingMinutes(date: string, clock: ReturnType<typeof bookingClock>) {
  if (date < clock.date) return [];
  const day = weekday.format(new Date(date)) as keyof typeof salon.opening_hours;
  const [open, close] = salon.opening_hours[day].split("-").map(toMinutes);
  if (open == null || close == null) return [];

  const starts: number[] = [];
  for (let minute = open; minute < close; minute += 15) {
    if (date > clock.date || minute > clock.minute) starts.push(minute);
  }
  return starts.map((start) => ({ start, close }));
}

// Legacy owner records can use an unpadded hour. Match the same valid wall-clock
// format and half-open intervals as the owner conflict checker.
const minutesSql = (column: string) => `CASE
  WHEN (${column} GLOB '[0-9]:[0-5][0-9]' OR ${column} GLOB '[0-2][0-9]:[0-5][0-9]')
    AND CAST(${column} AS INTEGER) < 24
  THEN CAST(${column} AS INTEGER) * 60 + CAST(substr(${column}, -2) AS INTEGER)
END`;

const candidates = `
WITH busy AS (
  SELECT staff_id, ${minutesSql("start_time")} AS start, ${minutesSql("end_time")} AS end
  FROM appointments WHERE scheduled_date = ?1 AND status != 'cancelled'
  UNION ALL
  SELECT staff_id, ${minutesSql("start_time")}, ${minutesSql("end_time")}
  FROM blocked_slots WHERE blocked_date = ?1
), slots AS (
  SELECT json_extract(value, '$.start') AS start, json_extract(value, '$.close') AS close
  FROM json_each(?3)
), candidates AS (
  SELECT slots.start, slots.start + services.duration AS end, staff.id AS staff_id,
    services.price, services.duration
  FROM slots CROSS JOIN services CROSS JOIN staff
  WHERE services.id = ?2 AND services.active = 1
    AND services.duration > 0 AND services.duration = CAST(services.duration AS INTEGER)
    AND slots.start + services.duration <= slots.close AND staff.active = 1
    AND NOT EXISTS (
      SELECT 1 FROM busy WHERE busy.staff_id = staff.id AND busy.start < busy.end
      AND busy.start < slots.start + services.duration AND slots.start < busy.end
    )
)`;

function formatTime(minute: number) {
  return `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
}

export const publicBooking = new Hono<BookingEnv>();

publicBooking.use("*", async (c, next) => {
  c.header("Cache-Control", "no-store");
  await next();
});

publicBooking.get("/services", async (c) => {
  const timeZone = c.env.SALON_TIME_ZONE || "UTC";
  const { results } = await c.env.DB.prepare(
    "SELECT id, name, duration FROM services WHERE active = 1 AND duration > 0 AND duration = CAST(duration AS INTEGER) ORDER BY name, id",
  ).all();
  return c.json({ services: results, today: bookingClock(timeZone).date, timeZone });
});

publicBooking.get("/times", async (c) => {
  const date = dateField.safeParse(c.req.query("date"));
  const serviceId = z.coerce.number().int().positive().safeParse(c.req.query("serviceId"));
  if (!date.success || !serviceId.success) return c.json({ error: "Choose a service and a valid date." }, 400);

  const starts = openingMinutes(date.data, bookingClock(c.env.SALON_TIME_ZONE || "UTC"));
  const { results } = await c.env.DB.prepare(
    `${candidates} SELECT DISTINCT start FROM candidates ORDER BY start`,
  ).bind(date.data, serviceId.data, JSON.stringify(starts)).all<{ start: number }>();
  return c.json({ times: results.map(({ start }) => formatTime(start)) });
});

publicBooking.post("/appointments", async (c) => {
  const parsed = bookingFields.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: "Check your service, date, time, name and email." }, 400);

  const { date, serviceId, time, name, email, requestId } = parsed.data;
  const identifier = `WEB-${requestId.toLowerCase()}`;
  const starts = openingMinutes(date, bookingClock(c.env.SALON_TIME_ZONE || "UTC"))
    .filter(({ start }) => formatTime(start) === time);
  const args = [date, serviceId, JSON.stringify(starts), identifier];
  const db = c.env.DB;

  // D1 executes the batch in a single transaction. Only create a client when
  // a chair is free, and use that row immediately to create the appointment.
  const results = await db.batch([
    db.prepare(`${candidates}
      INSERT INTO clients (name, email)
      SELECT ?5, ?6 WHERE EXISTS (SELECT 1 FROM candidates)
      AND NOT EXISTS (SELECT 1 FROM appointments WHERE identifier = ?4)
    `).bind(...args, name, email),
    db.prepare(`${candidates}
      INSERT INTO appointments (identifier, client_id, staff_id, scheduled_date, start_time, end_time, total_price)
      SELECT ?4, last_insert_rowid(), staff_id, ?1, ?5,
        printf('%02d:%02d', end / 60, end % 60), price
      FROM candidates WHERE changes() = 1 ORDER BY staff_id LIMIT 1
    `).bind(...args, time),
    db.prepare(`INSERT INTO appointment_services (appointment_id, service_id, price, duration)
      SELECT appointments.id, services.id, services.price, services.duration
      FROM appointments CROSS JOIN services
      WHERE appointments.identifier = ? AND services.id = ? AND changes() = 1
    `).bind(identifier, serviceId),
    db.prepare(`SELECT 1 AS confirmed FROM appointments JOIN clients ON clients.id = appointments.client_id
      JOIN appointment_services ON appointment_services.appointment_id = appointments.id
      WHERE identifier = ? AND scheduled_date = ? AND start_time = ?
        AND service_id = ? AND clients.name = ? AND clients.email = ?
    `).bind(identifier, date, time, serviceId, name, email),
  ]);

  if (!results[3].results.length) {
    return c.json({ error: "That time is no longer available. Choose another time." }, 409);
  }
  return c.json({ confirmed: true }, results[1].meta.changes ? 201 : 200);
});
