import { useEffect, useState } from "preact/hooks";
import salon from "../../salon.json";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

type Catalog = {
  services: { id: number; name: string; duration: number }[];
  today: string;
  timeZone: string;
};
type Availability = { times: string[] };

const endpoint = "/api/public/booking";
const control = "min-h-11 w-full rounded-md border border-input bg-background px-3 text-sm";
const timeFormat = new Intl.DateTimeFormat("en-US", {
  hour: "numeric", minute: "2-digit", timeZone: "UTC",
});
const displayTime = (time: string) => timeFormat.format(new Date(`2000-01-01T${time}:00Z`));

async function load<T>(path: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(`${endpoint}/${path}`, { signal });
  if (!response.ok) throw new Error("Booking information is unavailable.");
  return response.json();
}

export function PublicBooking() {
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [serviceId, setServiceId] = useState("");
  const [date, setDate] = useState("");
  const [time, setTime] = useState("");
  const [availability, setAvailability] = useState<Availability | null>(null);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [catalogError, setCatalogError] = useState(false);
  const [availabilityError, setAvailabilityError] = useState(false);
  const [bookingError, setBookingError] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [requestId, setRequestId] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    load<Catalog>("services", controller.signal)
      .then(setCatalog)
      .catch(() => { if (!controller.signal.aborted) setCatalogError(true); });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!serviceId || !date) return;
    const controller = new AbortController();
    const params = new URLSearchParams({ serviceId, date });
    load<Availability>(`times?${params}`, controller.signal)
      .then((result) => { if (!controller.signal.aborted) setAvailability(result); })
      .catch(() => { if (!controller.signal.aborted) setAvailabilityError(true); });
    return () => controller.abort();
  }, [serviceId, date, refresh]);

  function clearTimes() {
    setTime("");
    setAvailability(null);
    setAvailabilityError(false);
    setRequestId(null);
  }

  async function submit(event: Event) {
    event.preventDefault();
    if (busy || !availability?.times.includes(time)) return;
    setBusy(true);
    setBookingError("");
    try {
      const id = requestId ?? crypto.randomUUID();
      setRequestId(id);
      const response = await fetch(`${endpoint}/appointments`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ serviceId: Number(serviceId), date, time, name, email, requestId: id }),
      });
      if (response.ok) {
        setConfirmed(true);
        return;
      }
      const result = await response.json() as { error?: string };
      setBookingError(result.error || "Could not confirm your appointment. Try again.");
      if (response.status === 409) {
        clearTimes();
        setRefresh((value) => value + 1);
      }
    } catch {
      setBookingError("Could not confirm your appointment. Try again.");
    } finally {
      setBusy(false);
    }
  }

  const service = catalog?.services.find(({ id }) => String(id) === serviceId);

  return (
    <main className="mx-auto w-full max-w-xl px-4 py-8 sm:px-6 sm:py-12">
      <p className="text-sm text-muted-foreground">{salon.name}</p>
      <h1 className="mt-1 text-3xl font-semibold tracking-tight">Book an appointment</h1>

      {confirmed ? (
        <section role="status" className="mt-6 rounded-xl border bg-card p-5">
          <h2 className="text-xl font-semibold">Appointment confirmed</h2>
          <p className="mt-2">{service?.name} on {date} at {displayTime(time)} ({catalog?.timeZone}).</p>
          <a href="/book" className="mt-4 inline-flex min-h-11 items-center text-primary underline">Book another appointment</a>
        </section>
      ) : catalogError ? (
        <p role="alert" className="mt-6">Booking is unavailable right now. Refresh the page to try again.</p>
      ) : !catalog ? (
        <p role="status" className="mt-6">Loading services…</p>
      ) : !catalog.services.length ? (
        <p role="status" className="mt-6">There are no services available to book right now.</p>
      ) : (
        <form onSubmit={submit} className="mt-6 rounded-xl border bg-card p-5 sm:p-6">
          <fieldset disabled={busy} className="space-y-5">
            <div className="space-y-2">
              <Label htmlFor="booking-service">Service</Label>
              <select id="booking-service" className={control} required value={serviceId}
                onChange={(event) => { setServiceId(event.currentTarget.value); clearTimes(); }}>
                <option value="">Choose a service</option>
                {catalog.services.map(({ id, name, duration }) => (
                  <option key={id} value={id}>{name} ({duration} min)</option>
                ))}
              </select>
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="min-w-0 space-y-2">
                <Label htmlFor="booking-date">Date</Label>
                <Input id="booking-date" type="date" min={catalog.today} required className="min-h-11" value={date}
                  onInput={(event) => { setDate(event.currentTarget.value); clearTimes(); }} />
              </div>
              <div className="min-w-0 space-y-2">
                <Label htmlFor="booking-time">Time ({catalog.timeZone})</Label>
                <select id="booking-time" className={control} required disabled={!availability?.times.length}
                  value={time} onChange={(event) => { setTime(event.currentTarget.value); setRequestId(null); }}>
                  <option value="">Choose a time</option>
                  {availability?.times.map((slot) => <option key={slot} value={slot}>{displayTime(slot)}</option>)}
                </select>
              </div>
            </div>
            {serviceId && date && (availabilityError ? (
              <Button type="button" variant="outline" onClick={() => { clearTimes(); setRefresh((value) => value + 1); }}>
                Try loading times again
              </Button>
            ) : !availability ? (
              <p role="status" className="text-sm">Loading available times…</p>
            ) : availability.times.length === 0 ? (
              <p role="status" className="text-sm">No times are available on this date. Choose another date.</p>
            ) : null)}
            <div className="space-y-2">
              <Label htmlFor="booking-name">Name</Label>
              <Input id="booking-name" autoComplete="name" required maxLength={120} className="min-h-11" value={name}
                onInput={(event) => { setName(event.currentTarget.value); setRequestId(null); }} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="booking-email">Email</Label>
              <Input id="booking-email" type="email" autoComplete="email" required maxLength={254} className="min-h-11" value={email}
                onInput={(event) => { setEmail(event.currentTarget.value); setRequestId(null); }} />
            </div>
            {bookingError && <p role="alert" className="text-sm text-destructive">{bookingError}</p>}
            <Button type="submit" className="min-h-11 w-full" disabled={!time || busy}>
              {busy ? "Confirming…" : "Confirm appointment"}
            </Button>
          </fieldset>
        </form>
      )}
    </main>
  );
}
