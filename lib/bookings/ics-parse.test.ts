import { describe, expect, it } from "vitest";
import { applyMapping, autoMapColumns, requiredFieldsSatisfied } from "./import-mapping";
import { parseIcs } from "./ics-parse";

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

  it("bounds an endless repeat to one year either side of today", () => {
    const { rows } = parseIcs(cal("UID:1\r\nDTSTART:20200101T010000Z\r\nRRULE:FREQ=MONTHLY\r\nSUMMARY:A"), NOW);
    expect(rows[0].startAt).toBe("2025-06-01T01:00:00.000Z");
    expect(rows.at(-1)!.startAt).toBe("2027-05-01T01:00:00.000Z");
  });

  it("marks cancelled events and skips ones without a start", () => {
    const { rows } = parseIcs(cal("UID:1\r\nDTSTART:20260615T010000Z\r\nSTATUS:CANCELLED\r\nSUMMARY:A", "UID:2\r\nSUMMARY:B"), NOW);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("cancelled");
  });

  it("throws on text that is not a calendar", () => {
    expect(() => parseIcs("title,clientName\nA,B", NOW)).toThrow();
  });
});
