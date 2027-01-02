import { describe, expect, it } from "vitest";
import { applyMapping, autoMapColumns, requiredFieldsSatisfied } from "./import-mapping";
import { parseIcs } from "./ics-parse";
import { WINDOWS_ZONES, resolveTimeZone } from "./ics-zones";

const NOW = new Date("2026-06-01T00:00:00.000Z");
const cal = (...events: string[]) =>
  ["BEGIN:VCALENDAR", "VERSION:2.0", ...events.flatMap((e) => ["BEGIN:VEVENT", e, "END:VEVENT"]), "END:VCALENDAR"].join("\r\n");

describe("parseIcs", () => {
  it("turns an event into a row our columns already match", () => {
    const { headers, rows } = parseIcs(
      cal(
        [
          "UID:1",
          "DTSTART:20260615T010000Z",
          "DTEND:20260615T100000Z",
          "SUMMARY:Smith\\, Wedding",
          "LOCATION:Grand Ballroom",
          "DESCRIPTION:Ceremony\\nthen dinner",
          "ORGANIZER;CN=Owner:mailto:owner@studio.com",
          "ATTENDEE;CN=Owner:mailto:owner@studio.com",
          "ATTENDEE;CUTYPE=ROOM;CN=Hall:mailto:hall@studio.com",
          "ATTENDEE;CN=Jane Smith:mailto:jane@example.com",
        ].join("\r\n")
      ),
      NOW
    );
    expect(rows).toEqual([
      {
        title: "Smith, Wedding",
        clientName: "Jane Smith",
        clientEmail: "jane@example.com",
        startAt: "2026-06-15T01:00:00.000Z",
        endAt: "2026-06-15T10:00:00.000Z",
        locationAddress: "Grand Ballroom",
        notes: "Ceremony\nthen dinner",
        status: "",
      },
    ]);
    const mapping = autoMapColumns(headers);
    expect(requiredFieldsSatisfied(mapping)).toBe(true);
    expect(applyMapping(rows, mapping, { timeZone: "Asia/Manila", dateOrder: "MDY" })[0].issues).toEqual([]);
  });

  it("uses the title as the client name when the event has no guest", () => {
    const { rows } = parseIcs(cal("UID:1\r\nDTSTART:20260615T010000Z\r\nSUMMARY:Maria portrait"), NOW);
    expect(rows[0]).toMatchObject({ clientName: "Maria portrait", clientEmail: "", endAt: "" });
  });

  it("converts IANA zones, file-defined zones and DURATION", () => {
    const ics = cal(
      "UID:1\r\nDTSTART;TZID=America/New_York:20260615T090000\r\nDURATION:PT2H\r\nSUMMARY:A",
      "UID:2\r\nDTSTART;TZID=Singapore Standard Time:20260615T090000\r\nSUMMARY:B"
    ).replace(
      "VERSION:2.0",
      "VERSION:2.0\r\nBEGIN:VTIMEZONE\r\nTZID:Singapore Standard Time\r\nBEGIN:STANDARD\r\nDTSTART:16010101T000000\r\nTZOFFSETFROM:+0800\r\nTZOFFSETTO:+0800\r\nEND:STANDARD\r\nEND:VTIMEZONE"
    );
    const { rows } = parseIcs(ics, NOW);
    expect(rows[0]).toMatchObject({ startAt: "2026-06-15T13:00:00.000Z", endAt: "2026-06-15T15:00:00.000Z" });
    expect(rows[1].startAt).toBe("2026-06-15T01:00:00.000Z");
  });

  it("leaves floating times as wall time for the workspace timezone to settle", () => {
    const { rows } = parseIcs(cal("UID:1\r\nDTSTART:20260615T090000\r\nDTEND:20260615T103000\r\nSUMMARY:A"), NOW);
    expect(rows[0]).toMatchObject({ startAt: "2026-06-15 09:00", endAt: "2026-06-15 10:30" });
  });

  it("keeps a one-day all-day event on its day and a longer one visibly multi-day", () => {
    const { rows } = parseIcs(
      cal(
        "UID:1\r\nDTSTART;VALUE=DATE:20260615\r\nDTEND;VALUE=DATE:20260616\r\nSUMMARY:A",
        "UID:2\r\nDTSTART;VALUE=DATE:20260615\r\nDTEND;VALUE=DATE:20260618\r\nSUMMARY:B"
      ),
      NOW
    );
    expect(rows[0]).toMatchObject({ startAt: "2026-06-15", endAt: "" });
    expect(rows[1]).toMatchObject({ startAt: "2026-06-15", endAt: "2026-06-17" });
  });

  it("expands a repeating event, honouring skipped and moved dates", () => {
    const { rows } = parseIcs(
      cal(
        "UID:1\r\nDTSTART:20260615T010000Z\r\nDTEND:20260615T020000Z\r\nRRULE:FREQ=WEEKLY;COUNT=4\r\nEXDATE:20260622T010000Z\r\nSUMMARY:Class",
        "UID:1\r\nRECURRENCE-ID:20260629T010000Z\r\nDTSTART:20260630T030000Z\r\nDTEND:20260630T040000Z\r\nSUMMARY:Class (moved)"
      ),
      NOW
    );
    expect(rows.map((r) => [r.startAt, r.title])).toEqual([
      ["2026-06-15T01:00:00.000Z", "Class"],
      ["2026-06-30T03:00:00.000Z", "Class (moved)"],
      ["2026-07-06T01:00:00.000Z", "Class"],
    ]);
  });

  it("bounds an endless repeat to one year back and three months ahead", () => {
    const { rows } = parseIcs(cal("UID:1\r\nDTSTART:20200101T010000Z\r\nRRULE:FREQ=MONTHLY\r\nSUMMARY:A"), NOW);
    expect(rows[0].startAt).toBe("2025-06-01T01:00:00.000Z");
    expect(rows.at(-1)!.startAt).toBe("2026-08-01T01:00:00.000Z");
  });

  it("marks cancelled events and skips ones without a start", () => {
    const { rows } = parseIcs(cal("UID:1\r\nDTSTART:20260615T010000Z\r\nSTATUS:CANCELLED\r\nSUMMARY:A", "UID:2\r\nSUMMARY:B"), NOW);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("cancelled");
  });

  const starts = (ics: string) => parseIcs(ics, NOW).rows.map((r) => r.startAt);

  it("keeps an endless daily event under the 500-row limit", () => {
    const { rows } = parseIcs(cal("UID:1\r\nDTSTART:20200101T010000Z\r\nRRULE:FREQ=DAILY\r\nSUMMARY:A"), NOW);
    expect(rows.length).toBeGreaterThan(400);
    expect(rows.length).toBeLessThanOrEqual(500);
  });

  it("gives every date of one repeating event the same client key, and no other event", () => {
    const { headers, rows } = parseIcs(
      cal(
        "UID:1\r\nDTSTART:20260615T010000Z\r\nRRULE:FREQ=WEEKLY;COUNT=2\r\nSUMMARY:Piano",
        "UID:2\r\nDTSTART:20260616T010000Z\r\nRRULE:FREQ=WEEKLY;COUNT=2\r\nSUMMARY:Piano",
        "UID:3\r\nDTSTART:20260617T010000Z\r\nSUMMARY:Piano"
      ),
      NOW
    );
    const keys = applyMapping(rows, autoMapColumns(headers), { timeZone: "UTC", dateOrder: "MDY" }).map((r) => r.values.clientKey);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).toBe(keys[3]);
    expect(keys[2]).not.toBe(keys[0]);
    expect(keys[4]).toBeUndefined();
  });

  it("keeps the series' client on a date that was renamed or lost its guest", () => {
    const series = (guest: string) => [
      "BEGIN:VCALENDAR", "VERSION:2.0",
      "BEGIN:VEVENT", "UID:1", "DTSTART:20260601T010000Z", "RRULE:FREQ=WEEKLY;COUNT=2", "SUMMARY:Weekly shoot", guest, "END:VEVENT",
      "BEGIN:VEVENT", "UID:1", "RECURRENCE-ID:20260608T010000Z", "DTSTART:20260609T010000Z", "SUMMARY:Shoot moved", "END:VEVENT",
      "END:VCALENDAR",
    ].filter(Boolean).join("\r\n");
    const people = (guest: string) =>
      parseIcs(series(guest), new Date("2026-06-15T00:00:00Z")).rows.map((r) => [r.title, r.clientName, r.clientEmail]);
    expect(people("")).toEqual([["Weekly shoot", "Weekly shoot", ""], ["Shoot moved", "Weekly shoot", ""]]);
    expect(people("ATTENDEE;CN=Ana:mailto:ana@example.com")).toEqual([
      ["Weekly shoot", "Ana", "ana@example.com"], ["Shoot moved", "Ana", "ana@example.com"],
    ]);
  });

  it("takes the sender as the client when the studio was the one invited", () => {
    const event = [
      "UID:1", "DTSTART:20260615T010000Z", "SUMMARY:Shoot",
      "ORGANIZER;CN=Ana Client:mailto:ana@client.com",
      "ATTENDEE;CN=Ana Client:mailto:ana@client.com",
      "ATTENDEE;CN=Studio Owner:mailto:Owner@Studio.com",
    ].join("\r\n");
    const ana = { clientName: "Ana Client", clientEmail: "ana@client.com" };
    expect(parseIcs(cal(event), NOW, ["owner@studio.com"]).rows[0]).toMatchObject(ana);
    // Google names the exported calendar after its owner.
    const named = cal(event).replace("VERSION:2.0", "VERSION:2.0\r\nX-WR-CALNAME:owner@studio.com");
    expect(parseIcs(named, NOW).rows[0]).toMatchObject(ana);
  });

  it("never takes the studio or a shared calendar for the client", () => {
    const event = [
      "UID:1", "DTSTART:20260615T010000Z", "SUMMARY:Shoot",
      "ORGANIZER;CN=Shoots:mailto:abc@group.calendar.google.com",
      "ATTENDEE;CN=Owner:mailto:owner@studio.com",
    ];
    const own = ["owner@studio.com"];
    expect(parseIcs(cal(event.join("\r\n")), NOW, own).rows[0]).toMatchObject({ clientName: "Shoot", clientEmail: "" });
    const withGuest = [...event, "ATTENDEE;CN=Jo:mailto:jo@x.com"].join("\r\n");
    expect(parseIcs(cal(withGuest), NOW, own).rows[0].clientName).toBe("Jo");
  });

  it("keeps the first date of a date-list repeat, unless it was removed", () => {
    const event = "UID:1\r\nDTSTART:20260615T090000Z\r\nRDATE:20260617T090000Z,20260619T090000Z\r\nSUMMARY:A";
    expect(starts(cal(event))).toEqual(["2026-06-15T09:00:00.000Z", "2026-06-17T09:00:00.000Z", "2026-06-19T09:00:00.000Z"]);
    expect(starts(cal(`${event}\r\nEXDATE:20260615T090000Z`))).toHaveLength(2);
  });

  it("reads bare dates and period lists", () => {
    const { rows, skipped } = parseIcs(
      cal(
        "UID:1\r\nDTSTART:20260615\r\nSUMMARY:A",
        "UID:2\r\nDTSTART:20260615T090000Z\r\nRDATE;VALUE=PERIOD:20260616T090000Z/PT3H\r\nSUMMARY:B"
      ),
      NOW
    );
    expect(skipped).toBe(0);
    expect(rows.map((r) => [r.startAt, r.endAt])).toEqual([
      ["2026-06-15", ""],
      ["2026-06-15T09:00:00.000Z", ""],
      ["2026-06-16T09:00:00.000Z", "2026-06-16T12:00:00.000Z"],
    ]);
  });

  it("leaves out only the event it can't read, and counts it", () => {
    const { rows, skipped } = parseIcs(
      cal("UID:1\r\nDTSTART:soon\r\nSUMMARY:Bad", "UID:2\r\nDTSTART:20260615T090000Z\r\nSUMMARY:Good"),
      NOW
    );
    expect(rows.map((r) => r.title)).toEqual(["Good"]);
    expect(skipped).toBe(1);
  });

  it("includes a session moved into the window from far outside it", () => {
    const moved = (from: string, to: string) =>
      cal(
        "UID:1\r\nDTSTART:20240615T090000Z\r\nRRULE:FREQ=YEARLY;COUNT=5\r\nSUMMARY:A",
        `UID:1\r\nRECURRENCE-ID:${from}\r\nDTSTART:${to}\r\nSUMMARY:Moved`
      );
    expect(starts(moved("20240615T090000Z", "20260610T090000Z"))).toContain("2026-06-10T09:00:00.000Z");
    expect(starts(moved("20270615T090000Z", "20260610T090000Z"))).toContain("2026-06-10T09:00:00.000Z");
  });

  it("applies UTC skipped and moved dates in zones the file names but doesn't define", () => {
    const series = "UID:1\r\nDTSTART;TZID=America/New_York:20260615T090000\r\nRRULE:FREQ=WEEKLY;COUNT=3\r\nSUMMARY:A";
    expect(starts(cal(`${series}\r\nEXDATE:20260622T130000Z`))).toEqual(["2026-06-15T13:00:00.000Z", "2026-06-29T13:00:00.000Z"]);
    expect(
      starts(cal(series, "UID:1\r\nRECURRENCE-ID:20260622T130000Z\r\nDTSTART:20260623T130000Z\r\nSUMMARY:A"))
    ).toEqual(["2026-06-15T13:00:00.000Z", "2026-06-23T13:00:00.000Z", "2026-06-29T13:00:00.000Z"]);
  });

  it("keeps the wall time of a repeat across a clock change", () => {
    const ics = cal("UID:1\r\nDTSTART;TZID=America/New_York:20260301T090000\r\nRRULE:FREQ=WEEKLY;COUNT=2\r\nSUMMARY:A");
    expect(starts(ics)).toEqual(["2026-03-01T14:00:00.000Z", "2026-03-08T13:00:00.000Z"]);
  });

  it("understands Windows zone names and notes the ones nobody knows", () => {
    const at = (zone: string) => parseIcs(cal(`UID:1\r\nDTSTART;TZID=${zone}:20260615T090000\r\nSUMMARY:A`), NOW);
    expect(at("Eastern Standard Time").rows[0].startAt).toBe("2026-06-15T13:00:00.000Z");
    expect(at("/mozilla.org/20050126_1/America/New_York").rows[0].startAt).toBe("2026-06-15T13:00:00.000Z");
    const { headers, rows } = at("Studio Time");
    expect(rows[0].startAt).toBe("2026-06-15 09:00");
    expect(applyMapping(rows, autoMapColumns(headers), { timeZone: "Asia/Manila", dateOrder: "MDY" })[0].notes).toEqual([
      { field: "startAt", value: "Studio Time", reason: "timezone_unknown" },
    ]);
  });

  it("maps every Windows name to a zone this runtime knows", () => {
    for (const zone of Object.values(WINDOWS_ZONES)) expect(resolveTimeZone(zone), zone).toBe(zone);
  });

  it("throws on text that is not a calendar", () => {
    expect(() => parseIcs("title,clientName\nA,B", NOW)).toThrow();
  });
});
