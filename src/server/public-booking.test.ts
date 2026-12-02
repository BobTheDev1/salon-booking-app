import assert from "node:assert/strict";
import { test } from "node:test";
import { startApp } from "./test-helpers.ts";

const endpoint = "/api/public/booking";
const monday = new Date();
monday.setUTCDate(monday.getUTCDate() + 7 + (8 - monday.getUTCDay()) % 7);
const date = monday.toISOString().slice(0, 10);
const booking = () => ({
  serviceId: 1, date, time: "09:00", name: "Test Booking Customer",
  email: "booking@example.com", requestId: crypto.randomUUID(),
});

test("a guest can choose a service and time and confirm a booking visible on the owner calendar", async (t) => {
  const { guest, owner, db } = await startApp(t);
  db.exec("UPDATE services SET active = 0 WHERE id = 2");
  const catalog = await guest("GET", `${endpoint}/services`);
  assert.equal(catalog.status, 200);
  assert.ok(!catalog.body.services.some(({ id }: { id: number }) => id === 2));
  assert.deepEqual(catalog.body.services.find(({ id }: { id: number }) => id === 1),
    { id: 1, name: "Gel Manicure", duration: 60 });

  const slots = await guest("GET", `${endpoint}/times?serviceId=1&date=${date}`);
  assert.equal(slots.status, 200);
  assert.equal(slots.body.times[0], "09:00");
  assert.equal(slots.body.times.at(-1), "18:00");

  const details = booking();
  assert.deepEqual(await guest("POST", `${endpoint}/appointments`, details), { status: 201, body: { confirmed: true } });
  assert.deepEqual(await guest("POST", `${endpoint}/appointments`, details), { status: 200, body: { confirmed: true } });

  const calendar = `/api/calendar?start=${date}&end=${date}`;
  assert.equal((await guest("GET", calendar)).status, 401);
  const { body } = await owner("GET", calendar);
  assert.equal(body.appointments.length, 1);
  const [appointment] = body.appointments;
  assert.equal(appointment.client_name, details.name);
  assert.equal(appointment.status, "booked");
  assert.equal(appointment.start_time, details.time);
  assert.equal(appointment.end_time, "10:00");
  assert.ok(appointment.staff_id);
  assert.equal(appointment.appointment_services[0].service_name, "Gel Manicure");
  assert.equal(db.prepare("SELECT email FROM clients WHERE id = ?").get(appointment.client_id)?.email, details.email);
});

test("public booking excludes occupied, blocked and out-of-hours times and rechecks concurrent requests", async (t) => {
  const { guest, db } = await startApp(t);
  db.exec("UPDATE staff SET active = 0 WHERE id != 1");
  db.prepare("INSERT INTO blocked_slots (staff_id, blocked_date, start_time, end_time) VALUES (1, ?, '9:00', '10:00')").run(date);
  const path = `${endpoint}/times?serviceId=1&date=${date}`;
  const slots = await guest("GET", path);
  assert.ok(!slots.body.times.includes("09:00"));
  assert.ok(slots.body.times.includes("10:00"));
  for (const time of ["08:45", "09:00", "10:01", "18:15"]) {
    assert.equal((await guest("POST", `${endpoint}/appointments`, { ...booking(), time })).status, 409);
  }
  assert.equal((await guest("POST", `${endpoint}/appointments`, { ...booking(), date: "2000-01-01" })).status, 409);
  assert.equal((await guest("GET", `${endpoint}/times?serviceId=1&date=2030-02-30`)).status, 400);
  const results = await Promise.all([booking(), booking()].map((body) =>
    guest("POST", `${endpoint}/appointments`, { ...body, time: "10:00" })));
  assert.deepEqual(results.map(({ status }) => status).sort(), [201, 409]);
  assert.ok(!(await guest("GET", path)).body.times.includes("10:00"));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM clients WHERE email = 'booking@example.com'").get()?.n, 1);

  db.exec("UPDATE appointments SET status = 'cancelled'");
  assert.ok((await guest("GET", path)).body.times.includes("10:00"));
});
