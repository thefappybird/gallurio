import { hasTimeOfDay } from "@/lib/bookings/import-normalize";

/**
 * Formats a coerced ISO instant for people: workspace timezone, active locale.
 * `source` is the cell the instant came from; it decides whether a time shows.
 */
export function formatImportInstant(
  iso: string,
  locale: string,
  timeZone: string,
  source = iso
): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(locale, {
      dateStyle: "medium",
      ...(hasTimeOfDay(source) || /T\d{2}:/.test(source) ? { timeStyle: "short" } : {}),
      timeZone,
    }).format(date);
  } catch {
    return iso;
  }
}

/** "Sep 12, 2026, 5:00 – 11:59 PM" in the workspace timezone and active locale. */
export function formatImportRange(
  { startAt, endAt }: { startAt: Date; endAt: Date },
  locale: string,
  timeZone: string
): string {
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", timeZone }).formatRange(
    startAt,
    endAt
  );
}
