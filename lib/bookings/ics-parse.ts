import ICAL from "ical.js";
import { wallTimeInTzToUtc } from "@/lib/utils/timezone";
import type { ParsedCsv } from "@/lib/utils/csv-parse";

/**
 * Reads an iCalendar (.ics) file into the same headers + rows shape the CSV and
 * XLSX paths produce, so mapping, validation and preview are shared.
 *
 * Runs in the browser only (loaded on demand by the import sheet): a hostile
 * repeat rule can then only slow down the tab that opened it, never the server.
 */

/** Template column names, so the importer matches every column unaided. */
const HEADERS = ["title", "clientName", "clientEmail", "startAt", "endAt", "locationAddress", "notes", "status"] as const;

const YEAR_MS = 365 * 24 * 60 * 60 * 1000;
/** Occurrences walked per repeating event (a daily event covers 50+ years). */
const MAX_STEPS = 20_000;
/** Far past the importer's row limit; only stops runaway files early. */
const MAX_ROWS = 5_000;

const pad = (n: number) => String(n).padStart(2, "0");

function isKnownTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * An instant when the file says which zone it means; otherwise plain wall time,
 * which the importer reads in the workspace timezone. All-day values stay dates.
 */
function toCell(time: ICAL.Time, tzid: string | undefined): string {
  const day = `${time.year}-${pad(time.month)}-${pad(time.day)}`;
  if (time.isDate) return day;
  const clock = `${pad(time.hour)}:${pad(time.minute)}`;
  if (time.zone && time.zone.tzid !== "floating") return new Date(time.toUnixTime() * 1000).toISOString();
  return tzid && isKnownTimeZone(tzid) ? wallTimeInTzToUtc(day, clock, tzid) : `${day} ${clock}`;
}

function tzidOf(event: ICAL.Event, name: string): string | undefined {
  return event.component.getFirstProperty(name)?.getFirstParameter("tzid") || undefined;
}

const emailOf = (property: ICAL.Property | null) =>
  String(property?.getFirstValue() ?? "").replace(/^mailto:/i, "").trim();

/** The first invited person who is not the organizer; rooms and equipment don't count. */
function guestOf(event: ICAL.Event): { name: string; email: string } | null {
  const organizer = emailOf(event.component.getFirstProperty("organizer")).toLowerCase();
  for (const attendee of event.attendees) {
    const type = (attendee.getFirstParameter("cutype") || "").toUpperCase();
    if (type === "ROOM" || type === "RESOURCE") continue;
    const email = emailOf(attendee);
    if (email && email.toLowerCase() === organizer) continue;
    const name = (attendee.getFirstParameter("cn") || "").trim() || email;
    if (name) return { name, email };
  }
  return null;
}

function toRow(event: ICAL.Event, start: ICAL.Time, end: ICAL.Time): Record<string, string> {
  const startAt = toCell(start, tzidOf(event, "dtstart"));
  let last = end;
  if (end.isDate) {
    // DTEND is exclusive for all-day events: a one-day event ends "tomorrow".
    last = end.clone();
    last.adjust(-1, 0, 0, 0);
  }
  const endAt = toCell(last, tzidOf(event, "dtend") ?? tzidOf(event, "dtstart"));
  const title = (event.summary ?? "").trim();
  const guest = guestOf(event);
  const cancelled = String(event.component.getFirstPropertyValue("status") ?? "").toUpperCase() === "CANCELLED";
  return {
    title,
    clientName: guest?.name ?? title,
    clientEmail: guest?.email ?? "",
    startAt,
    endAt: endAt === startAt ? "" : endAt,
    locationAddress: (event.location ?? "").trim(),
    notes: (event.description ?? "").trim(),
    status: cancelled ? "cancelled" : "",
  };
}

/** Throws when `text` is not a readable iCalendar file. */
export function parseIcs(text: string, now: Date = new Date()): ParsedCsv {
  const parsed = ICAL.parse(text) as unknown[];
  // One file may hold several calendars; a single one comes back unwrapped.
  const calendars = (typeof parsed[0] === "string" ? [parsed] : parsed).map((c) => new ICAL.Component(c as never));
  if (calendars.length === 0 || calendars.some((c) => c.name !== "vcalendar")) throw new Error("not_a_calendar");

  const from = now.getTime() - YEAR_MS;
  const to = now.getTime() + YEAR_MS;
  const rows: Record<string, string>[] = [];

  for (const calendar of calendars) {
    const components = calendar.getAllSubcomponents("vevent").filter((c) => c.getFirstPropertyValue("dtstart"));
    const masters = new Set(
      components.filter((c) => !c.getFirstProperty("recurrence-id")).map((c) => c.getFirstPropertyValue("uid")),
    );
    for (const component of components) {
      const isException = component.getFirstProperty("recurrence-id") !== null;
      const uid = component.getFirstPropertyValue("uid");
      // Moved occurrences are read through their series, unless the series isn't in the file.
      if (isException && masters.has(uid)) continue;

      const exceptions = components.filter(
        (c) => c !== component && c.getFirstProperty("recurrence-id") && c.getFirstPropertyValue("uid") === uid,
      );
      const event = new ICAL.Event(component, { exceptions: isException ? [] : exceptions });
      if (isException || !event.isRecurring()) {
        rows.push(toRow(event, event.startDate, event.endDate));
      } else {
        const iterator = event.iterator();
        for (let step = 0; step < MAX_STEPS; step++) {
          const next = iterator.next();
          if (!next) break;
          const at = next.toUnixTime() * 1000;
          if (at > to) break;
          if (at < from) continue;
          const occurrence = event.getOccurrenceDetails(next);
          rows.push(toRow(occurrence.item, occurrence.startDate, occurrence.endDate));
        }
      }
      if (rows.length > MAX_ROWS) return { headers: [...HEADERS], rows };
    }
  }

  return { headers: [...HEADERS], rows };
}
