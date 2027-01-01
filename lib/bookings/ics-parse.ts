import ICAL from "ical.js";
import type { ParsedCsv } from "@/lib/utils/csv-parse";
import { ICS_SERIES_KEY, ICS_UNKNOWN_ZONE_KEY } from "./import-mapping";
import { resolveTimeZone } from "./ics-zones";

/**
 * Reads an iCalendar (.ics) file into the same headers + rows shape the CSV and
 * XLSX paths produce, so mapping, validation and preview are shared.
 *
 * Runs in the browser only (loaded on demand by the import sheet): a hostile
 * repeat rule can then only slow down the tab that opened it, never the server.
 */

/** Template column names, so the importer matches every column unaided. */
const HEADERS = ["title", "clientName", "clientEmail", "startAt", "endAt", "locationAddress", "notes", "status"] as const;

const DAY_MS = 24 * 60 * 60 * 1000;
/** How much of a repeating event is imported, either side of today. */
const PAST_MS = 365 * DAY_MS;
const FUTURE_MS = 92 * DAY_MS;
/** Occurrences walked per repeat rule (a daily event covers 50+ years). */
const MAX_STEPS = 20_000;
/** Far past the importer's row limit; only stops runaway files early. */
const MAX_ROWS = 20_000;

export type ParsedIcs = ParsedCsv & {
  /** Events left out because they could not be read. */
  skipped: number;
  /** The file holds more than MAX_ROWS; the rows are incomplete. */
  truncated: boolean;
};

const pad = (n: number) => String(n).padStart(2, "0");
const ms = (time: ICAL.Time) => time.toUnixTime() * 1000;
const dayOf = (time: ICAL.Time) => `${time.year}-${pad(time.month)}-${pad(time.day)}`;

/** An IANA zone for files that name one without defining it. */
class IanaZone extends ICAL.Timezone {
  private readonly format: Intl.DateTimeFormat;

  constructor(tzid: string, timeZone: string) {
    super({ tzid } as never);
    this.format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  }

  private offsetAt(instant: number): number {
    const part: Record<string, number> = {};
    for (const { type, value } of this.format.formatToParts(instant)) part[type] = Number(value);
    return Date.UTC(part.year, part.month - 1, part.day, part.hour, part.minute, part.second) - instant;
  }

  /** Seconds from UTC at a wall time; the second look settles clock changes. */
  override utcOffset(time: ICAL.Time): number {
    const wall = Date.UTC(time.year, time.month - 1, time.day, time.hour, time.minute, time.second);
    return this.offsetAt(wall - this.offsetAt(wall)) / 1000;
  }
}

/** Teaches the calendar library every zone this calendar names but doesn't define. */
function registerZones(calendar: ICAL.Component) {
  const defined = new Set(calendar.getAllSubcomponents("vtimezone").map((z) => z.getFirstPropertyValue("tzid")));
  for (const event of calendar.getAllSubcomponents("vevent")) {
    for (const property of event.getAllProperties()) {
      const tzid = property.getFirstParameter("tzid");
      if (!tzid || defined.has(tzid) || ICAL.TimezoneService.has(tzid)) continue;
      const timeZone = resolveTimeZone(tzid);
      if (timeZone) ICAL.TimezoneService.register(new IanaZone(tzid, timeZone), tzid);
    }
  }
}

const isFloating = (time: ICAL.Time) => !time.zone || time.zone.tzid === "floating";

/**
 * An instant when the file says which zone it means; otherwise plain wall time,
 * which the importer reads in the workspace timezone. All-day values stay dates.
 */
function toCell(time: ICAL.Time): string {
  if (time.isDate) return dayOf(time);
  if (isFloating(time)) return `${dayOf(time)} ${pad(time.hour)}:${pad(time.minute)}`;
  return new Date(ms(time)).toISOString();
}

const emailOf = (property: ICAL.Property | null) =>
  String(property?.getFirstValue() ?? "").replace(/^mailto:/i, "").trim();

function personOf(property: ICAL.Property): { name: string; email: string } {
  const email = emailOf(property);
  return { name: (property.getFirstParameter("cn") || "").trim() || email, email };
}

/**
 * Who the event is with. The studio's own addresses are never the client: when
 * the studio was invited, that is whoever sent the invitation. Otherwise it is
 * the first invited person who is not the organizer. Rooms don't count.
 */
function guestOf(event: ICAL.Event, own: ReadonlySet<string>): { name: string; email: string } | null {
  const host = event.component.getFirstProperty("organizer");
  const hostEmail = emailOf(host).toLowerCase();
  const people = event.attendees
    .filter((a) => !["ROOM", "RESOURCE"].includes((a.getFirstParameter("cutype") || "").toUpperCase()))
    .map(personOf);
  const invited = people.some((p) => own.has(p.email.toLowerCase()));
  // A shared calendar can be the organizer on paper; it is not a person.
  if (host && hostEmail && invited && !own.has(hostEmail) && !hostEmail.endsWith("calendar.google.com")) {
    return personOf(host);
  }
  return (
    people.find((p) => p.name && !own.has(p.email.toLowerCase()) && !(p.email && p.email.toLowerCase() === hostEmail)) ??
    null
  );
}

/** `series` is the repeating event a changed date belongs to: its client still applies when the date names none. */
function toRow(
  event: ICAL.Event,
  start: ICAL.Time,
  end: ICAL.Time,
  own: ReadonlySet<string>,
  series: ICAL.Event = event
): Record<string, string> {
  const startAt = toCell(start);
  let last = end;
  if (end.isDate) {
    // DTEND is exclusive for all-day events: a one-day event ends "tomorrow".
    last = end.clone();
    last.adjust(-1, 0, 0, 0);
  }
  const endAt = toCell(last);
  const title = (event.summary ?? "").trim();
  const guest = guestOf(event, own) ?? guestOf(series, own);
  const cancelled = String(event.component.getFirstPropertyValue("status") ?? "").toUpperCase() === "CANCELLED";
  const zone = event.component.getFirstProperty("dtstart")?.getFirstParameter("tzid");
  return {
    title,
    clientName: guest?.name ?? ((series.summary ?? "").trim() || title),
    clientEmail: guest?.email ?? "",
    startAt,
    endAt: endAt === startAt ? "" : endAt,
    locationAddress: (event.location ?? "").trim(),
    notes: (event.description ?? "").trim(),
    status: cancelled ? "cancelled" : "",
    ...(zone && !start.isDate && isFloating(start) ? { [ICS_UNKNOWN_ZONE_KEY]: zone } : {}),
  };
}

const valuesOf = (component: ICAL.Component, name: string) =>
  component.getAllProperties(name).flatMap((p) => p.getValues() as (ICAL.Time | ICAL.Period)[]);

type Occurrence = { at: number; row: Record<string, string> };

/** Every occurrence of a repeating event near today, with its skipped and moved dates applied. */
function expand(
  component: ICAL.Component,
  exceptions: ICAL.Component[],
  from: number,
  to: number,
  own: ReadonlySet<string>
): Occurrence[] {
  const series = new ICAL.Event(component, { exceptions });
  const start = series.startDate;
  const inWindow = (time: ICAL.Time) => ms(time) >= from && ms(time) <= to;

  // The start date always counts, even when the repeats are a plain date list.
  const dates = new Map<number, ICAL.Time>([[ms(start), start]]);
  const ends = new Map<number, ICAL.Time>();
  for (const value of valuesOf(component, "rdate")) {
    const time = value instanceof ICAL.Period ? value.start : value;
    dates.set(ms(time), time);
    if (value instanceof ICAL.Period) ends.set(ms(time), value.getEnd());
  }
  for (const rule of component.getAllProperties("rrule")) {
    const iterator = (rule.getFirstValue() as ICAL.Recur).iterator(start);
    for (let step = 0; ; step++) {
      if (step === MAX_STEPS) throw new Error("too_many_repeats");
      const next = iterator.next();
      if (!next || ms(next) > to) break;
      if (ms(next) >= from) dates.set(ms(next), next.clone());
    }
  }

  const skippedTimes = new Set<number>();
  const skippedDays = new Set<string>();
  for (const value of valuesOf(component, "exdate") as ICAL.Time[]) {
    if (value.isDate || start.isDate) skippedDays.add(dayOf(value));
    else skippedTimes.add(ms(value));
  }
  const utc = ICAL.Timezone.utcTimezone;
  const replaced = new Set<string>();
  const out: Occurrence[] = [];
  for (const exception of exceptions) {
    const event = new ICAL.Event(exception);
    const original = event.recurrenceId;
    replaced.add(original.toString()).add(original.convertToZone(utc).toString());
    // Judged by both dates: a session moved into the window counts.
    if (inWindow(event.startDate) || inWindow(original)) {
      out.push({ at: ms(event.startDate), row: toRow(event, event.startDate, event.endDate, own, series) });
    }
  }

  for (const [at, time] of dates) {
    if (skippedTimes.has(at) || skippedDays.has(dayOf(time))) continue;
    if (replaced.has(time.toString()) || replaced.has(time.convertToZone(utc).toString())) continue;
    const { item, startDate, endDate } = series.getOccurrenceDetails(time);
    if (!inWindow(startDate)) continue;
    out.push({ at: ms(startDate), row: toRow(item, startDate, ends.get(at) ?? endDate, own) });
  }
  return out.sort((a, b) => a.at - b.at);
}

/** Dates written without `VALUE=DATE` are common in hand-made exports. */
const BARE_DATE = /^((?:DTSTART|DTEND|RECURRENCE-ID|EXDATE|RDATE)(?![^:\r\n]*VALUE=)[^:\r\n]*):(?=\d{8}(?:,\d{8})*\r?$)/gim;

/**
 * Throws when `text` is not a readable iCalendar file. `ownEmails` are the
 * studio's addresses, which are never taken for the client.
 */
export function parseIcs(text: string, now: Date = new Date(), ownEmails: readonly string[] = []): ParsedIcs {
  const parsed = ICAL.parse(text.replace(BARE_DATE, "$1;VALUE=DATE:")) as unknown[];
  // One file may hold several calendars; a single one comes back unwrapped.
  const calendars = (typeof parsed[0] === "string" ? [parsed] : parsed).map((c) => new ICAL.Component(c as never));
  if (calendars.length === 0 || calendars.some((c) => c.name !== "vcalendar")) throw new Error("not_a_calendar");

  const from = now.getTime() - PAST_MS;
  const to = now.getTime() + FUTURE_MS;
  const headers = [...HEADERS];
  const rows: Record<string, string>[] = [];
  let skipped = 0;
  let series = 0;

  for (const calendar of calendars) {
    registerZones(calendar);
    // Google names a calendar after its owner's address.
    const calendarName = String(calendar.getFirstPropertyValue("x-wr-calname") ?? "");
    const own = new Set([...ownEmails, calendarName].map((e) => e.trim().toLowerCase()).filter((e) => e.includes("@")));

    const events: ICAL.Component[] = [];
    const exceptionsByUid = new Map<unknown, ICAL.Component[]>();
    for (const component of calendar.getAllSubcomponents("vevent")) {
      if (!component.hasProperty("dtstart")) continue;
      if (!component.hasProperty("recurrence-id")) {
        events.push(component);
        continue;
      }
      try {
        // Read once here, so one bad moved date can't take its series down.
        const event = new ICAL.Event(component);
        ms(event.recurrenceId);
        toRow(event, event.startDate, event.endDate, own);
        const uid = component.getFirstPropertyValue("uid");
        exceptionsByUid.set(uid, [...(exceptionsByUid.get(uid) ?? []), component]);
      } catch {
        skipped++;
      }
    }

    for (const component of events) {
      try {
        if (!component.hasProperty("rrule") && !component.hasProperty("rdate")) {
          const event = new ICAL.Event(component);
          rows.push(toRow(event, event.startDate, event.endDate, own));
          continue;
        }
        const uid = component.getFirstPropertyValue("uid");
        const exceptions = exceptionsByUid.get(uid) ?? [];
        exceptionsByUid.delete(uid);
        const key = String(++series);
        for (const { row } of expand(component, exceptions, from, to, own)) rows.push({ ...row, [ICS_SERIES_KEY]: key });
      } catch {
        skipped++;
      }
      if (rows.length > MAX_ROWS) return { headers, rows, skipped, truncated: true };
    }
    // Moved dates whose series isn't in the file stand on their own, but still belong together.
    for (const group of exceptionsByUid.values()) {
      const key = String(++series);
      for (const component of group) {
        const event = new ICAL.Event(component);
        rows.push({ ...toRow(event, event.startDate, event.endDate, own), [ICS_SERIES_KEY]: key });
      }
    }
    if (rows.length > MAX_ROWS) return { headers, rows, skipped, truncated: true };
  }

  return { headers, rows, skipped, truncated: false };
}
