/**
 * Picking a date range out of a calendar that holds more events than one
 * import can take. Days are "YYYY-MM-DD", which compare correctly as text.
 */

/** The workspace day a parsed calendar row starts on. */
export function rowDay(startAt: string, timeZone: string): string {
  // Plain dates and wall times already name their day; instants need the zone.
  if (!startAt.endsWith("Z")) return startAt.slice(0, 10);
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(
    new Date(startAt)
  );
}

export type DayRange = { from: string; to: string };

/** From today forward, as far as fits; for a calendar with only past events, the latest that fit. */
export function suggestRange(days: readonly string[], today: string, max: number): DayRange {
  const sorted = [...days].sort();
  const upcoming = sorted.filter((d) => d >= today);
  if (upcoming.length > 0) {
    const cut = upcoming[max];
    // Stop before the first day that would not fit whole.
    const fitting = cut ? upcoming.filter((d) => d < cut) : upcoming;
    return { from: upcoming[0], to: fitting.at(-1) ?? upcoming[0] };
  }
  const cut = sorted.at(-max - 1);
  const fitting = cut ? sorted.filter((d) => d > cut) : sorted;
  const to = sorted.at(-1) ?? today;
  return { from: fitting[0] ?? to, to };
}
