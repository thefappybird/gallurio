/**
 * Timezone-aware session validation helpers.
 *
 * The Zod schema in lib/validators/booking.ts performs a cheap UTC-day check as
 * a baseline sanity guard. This module provides the authoritative tz-aware check
 * that route handlers call after parse — where the workspace timezone is known.
 */

import { dayBoundInTz } from "@/lib/utils/timezone";

export const FALLBACK_TZ = "Asia/Manila";

const dateFormatter = (timeZone: string) =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });

/**
 * Verify that every session's startAt and endAt fall on the same calendar day
 * in the given IANA timezone.
 *
 * Returns `{ ok: true }` when all sessions pass, or
 * `{ ok: false, sessionIndex: number }` pointing at the first offending session.
 *
 * @example
 *   const result = sessionsAreSameDayInTz(parsed.sessions, workspace.timezone ?? FALLBACK_TZ);
 *   if (!result.ok) {
 *     return NextResponse.json(
 *       { error: `Session ${result.sessionIndex} crosses midnight in the workspace timezone` },
 *       { status: 400 }
 *     );
 *   }
 */
export function sessionsAreSameDayInTz(
  sessions: { startAt: Date; endAt: Date }[],
  timeZone: string
): { ok: true } | { ok: false; sessionIndex: number } {
  const fmt = dateFormatter(timeZone);

  for (let i = 0; i < sessions.length; i++) {
    const { startAt, endAt } = sessions[i];
    const startDay = fmt.format(startAt);
    const endDay = fmt.format(endAt);
    if (startDay !== endDay) {
      return { ok: false, sessionIndex: i };
    }
  }

  return { ok: true };
}

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/**
 * Sessions are single-day, so one that runs past midnight (8 PM to 2 AM)
 * becomes two: up to 11:59 PM, then from midnight. One that stops exactly at
 * midnight is only trimmed. Sessions of 24 hours or more come back unchanged,
 * for `sessionsAreSameDayInTz` to refuse.
 */
export function splitAtMidnight(
  session: { startAt: Date; endAt: Date },
  timeZone: string
): { startAt: Date; endAt: Date }[] {
  const { startAt, endAt } = session;
  const endDay = dateFormatter(timeZone).format(endAt);
  if (sessionsAreSameDayInTz([session], timeZone).ok || endAt.getTime() - startAt.getTime() >= DAY_MS) {
    return [session];
  }
  const midnight = dayBoundInTz(endDay, timeZone, 0, 0, 0, 0);
  const evening = {
    startAt,
    endAt: new Date(Math.max(startAt.getTime(), midnight.getTime() - MINUTE_MS)),
  };
  return endAt > midnight ? [evening, { startAt: midnight, endAt }] : [evening];
}
