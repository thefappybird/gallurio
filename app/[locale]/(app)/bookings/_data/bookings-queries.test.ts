import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Types } from "mongoose";
import {
  startInMemoryMongo,
  stopInMemoryMongo,
  clearCollections,
} from "@/test-utils/mongo";
import { countQueries } from "@/test-utils/query-counter";
import { Booking, ActivityLog } from "@/lib/db/models";
import {
  listBookings,
  getBookingActivity,
} from "./bookings-queries";

const workspaceId = new Types.ObjectId();
const otherWorkspaceId = new Types.ObjectId();
const clientId = new Types.ObjectId();
const teamA = new Types.ObjectId();
const teamB = new Types.ObjectId();

beforeAll(async () => {
  await startInMemoryMongo();
});

afterAll(async () => {
  await stopInMemoryMongo();
});

beforeEach(async () => {
  await clearCollections();
});

function days(n: number) {
  const d = new Date();
  d.setDate(d.getDate() + n);
  return d;
}

async function seedBooking(
  wid: Types.ObjectId,
  overrides: Partial<{
    title: string;
    clientName: string;
    status: string;
    startAt: Date;
    location: { address: string };
    teamId: Types.ObjectId;
    clientId: Types.ObjectId;
    bookedAt: Date | null;
    total: number;
  }> = {}
) {
  const start = overrides.startAt ?? days(1);
  return Booking.create({
    workspaceId: wid,
    teamId: overrides.teamId ?? teamA,
    clientId: overrides.clientId ?? clientId,
    clientName: overrides.clientName ?? "Demo Client",
    title: overrides.title ?? "Demo Booking",
    status: overrides.status ?? "booked",
    bookedAt: overrides.bookedAt ?? null,
    sessions: [{ startAt: start, endAt: start }],
    firstSessionStart: start,
    lastSessionEnd: start,
    location: overrides.location ?? { address: "" },
    amount: { total: overrides.total ?? 50_000, deposit: 10_000, currency: "PHP" },
  });
}

describe("listBookings", () => {
it("table page load is exactly one find + one count, both on bookings", async () => {
await seedBooking(workspaceId);
const { queries } = await countQueries(() =>
listBookings(workspaceId, {}, { page: 1, limit: 10 })
);
expect(queries.map((q) => `${q.collection}.${q.method}`).sort()).toEqual([
"bookings.countDocuments",
"bookings.find",
]);
});

  it("returns bookings sorted ascending by firstSessionStart", async () => {
    await seedBooking(workspaceId, { startAt: days(5) });
    await seedBooking(workspaceId, { startAt: days(1) });
    await seedBooking(workspaceId, { startAt: days(3) });

    const { rows, total } = await listBookings(workspaceId);
    expect(rows).toHaveLength(3);
    expect(total).toBe(3);
    expect(rows[0].firstSessionStart.getTime()).toBeLessThan(rows[1].firstSessionStart.getTime());
    expect(rows[1].firstSessionStart.getTime()).toBeLessThan(rows[2].firstSessionStart.getTime());
  });

  it("sorts by bookedAt desc when a sort is given", async () => {
    await seedBooking(workspaceId, { title: "old", bookedAt: days(-5) });
    await seedBooking(workspaceId, { title: "new", bookedAt: days(-1) });
    await seedBooking(workspaceId, { title: "mid", bookedAt: days(-3) });

    const { rows } = await listBookings(
      workspaceId,
      {},
      { page: 1, limit: 10, sort: { field: "bookedAt", dir: "desc" } }
    );
    expect(rows.map((r) => r.title)).toEqual(["new", "mid", "old"]);
  });

  it("text sort is case-insensitive via collation", async () => {
    await seedBooking(workspaceId, { title: "banana" });
    await seedBooking(workspaceId, { title: "Cherry" });
    await seedBooking(workspaceId, { title: "apple" });

    const { rows } = await listBookings(
      workspaceId,
      {},
      { page: 1, limit: 10, sort: { field: "title", dir: "asc", text: true } }
    );
    expect(rows.map((r) => r.title)).toEqual(["apple", "banana", "Cherry"]);
  });

  it("sorts by amount.total asc", async () => {
    await seedBooking(workspaceId, { title: "b", total: 300 });
    await seedBooking(workspaceId, { title: "a", total: 100 });
    await seedBooking(workspaceId, { title: "c", total: 200 });

    const { rows } = await listBookings(
      workspaceId,
      {},
      { page: 1, limit: 10, sort: { field: "amount.total", dir: "asc" } }
    );
    expect(rows.map((r) => r.title)).toEqual(["a", "c", "b"]);
  });

  it("_id tie-break keeps pages disjoint and complete when sort values tie", async () => {
    const tied = days(-2);
    for (let i = 0; i < 5; i++) await seedBooking(workspaceId, { title: `t${i}`, bookedAt: tied });
    const sort = { field: "bookedAt", dir: "desc" as const };

    const p1 = await listBookings(workspaceId, {}, { page: 1, limit: 2, sort });
    const p2 = await listBookings(workspaceId, {}, { page: 2, limit: 2, sort });
    const p3 = await listBookings(workspaceId, {}, { page: 3, limit: 2, sort });
    const ids = [...p1.rows, ...p2.rows, ...p3.rows].map((r) => String(r._id));
    expect(new Set(ids).size).toBe(5);
    expect(p1.total).toBe(5);
  });

  it("sorted listing never returns another workspace's rows", async () => {
    await seedBooking(workspaceId, { title: "mine", bookedAt: days(-1) });
    await seedBooking(otherWorkspaceId, { title: "theirs", bookedAt: days(-1) });

    const { rows, total } = await listBookings(
      workspaceId,
      {},
      { page: 1, limit: 10, sort: { field: "bookedAt", dir: "desc" } }
    );
    expect(rows.map((r) => r.title)).toEqual(["mine"]);
    expect(total).toBe(1);
  });

  it("narrows to one client without leaking another workspace's rows", async () => {
    const other = new Types.ObjectId();
    await seedBooking(workspaceId, { title: "Mine" });
    await seedBooking(workspaceId, { title: "Someone else", clientId: other });
    await seedBooking(otherWorkspaceId, { title: "Foreign" });
    const { rows } = await listBookings(workspaceId, { clientId });
    expect(rows.map((r) => r.title)).toEqual(["Mine"]);
  });

  it("excludes cancelled by default", async () => {
    await seedBooking(workspaceId, { status: "booked" });
    await seedBooking(workspaceId, { status: "cancelled" });

    const { rows } = await listBookings(workspaceId);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("booked");
  });

  it("includes cancelled when includeCancelled is true", async () => {
    await seedBooking(workspaceId, { status: "booked" });
    await seedBooking(workspaceId, { status: "cancelled" });

    const { rows } = await listBookings(workspaceId, { includeCancelled: true });
    expect(rows).toHaveLength(2);
  });

  it("excludes draft bookings by default", async () => {
    await seedBooking(workspaceId, { status: "booked" });
    await seedBooking(workspaceId, { status: "draft" });

    const { rows } = await listBookings(workspaceId);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("booked");
  });

  it("excludes both draft and cancelled by default", async () => {
    await seedBooking(workspaceId, { status: "booked" });
    await seedBooking(workspaceId, { status: "draft" });
    await seedBooking(workspaceId, { status: "cancelled" });

    const { rows } = await listBookings(workspaceId);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("booked");
  });

  it("includes drafts when includeDrafts is true", async () => {
    await seedBooking(workspaceId, { status: "booked" });
    await seedBooking(workspaceId, { status: "draft" });

    const { rows } = await listBookings(workspaceId, { includeDrafts: true });
    expect(rows).toHaveLength(2);
  });

  it("still hides cancelled when only includeDrafts is true", async () => {
    await seedBooking(workspaceId, { status: "draft" });
    await seedBooking(workspaceId, { status: "cancelled" });

    const { rows } = await listBookings(workspaceId, { includeDrafts: true });
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("draft");
  });

  it("returns drafts when explicitly filtering by status draft", async () => {
    await seedBooking(workspaceId, { status: "booked" });
    await seedBooking(workspaceId, { status: "draft" });

    const { rows } = await listBookings(workspaceId, { status: "draft" });
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("draft");
  });

  it("filters by exact status", async () => {
    await seedBooking(workspaceId, { status: "completed" });
    await seedBooking(workspaceId, { status: "booked" });
    await seedBooking(workspaceId, { status: "booked" });

    const { rows } = await listBookings(workspaceId, { status: "completed" });
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("completed");
  });

  it("filters by date range via firstSessionStart (inclusive)", async () => {
    await seedBooking(workspaceId, { startAt: days(-5) });
    await seedBooking(workspaceId, { startAt: days(5) });
    await seedBooking(workspaceId, { startAt: days(15) });

    const { rows } = await listBookings(workspaceId, {
      from: days(0),
      to: days(10),
    });
    expect(rows).toHaveLength(1);
  });

  it("searches across title, clientName, and location.address (case-insensitive)", async () => {
    await seedBooking(workspaceId, {
      title: "Carter Wedding",
      clientName: "Emma Carter",
    });
    await seedBooking(workspaceId, {
      title: "Shah Engagement",
      clientName: "Priya Shah",
    });
    await seedBooking(workspaceId, {
      title: "Generic",
      location: { address: "100 carter Ave" },
    });

    const { rows } = await listBookings(workspaceId, { q: "carter" });
    expect(rows).toHaveLength(2);
  });

  it("escapes regex special chars in search", async () => {
    await seedBooking(workspaceId, { title: "Wedding (Outdoor)" });
    const { rows } = await listBookings(workspaceId, { q: "Wedding (Outdoor)" });
    expect(rows).toHaveLength(1);
  });

  it("never leaks another workspace's bookings", async () => {
    await seedBooking(otherWorkspaceId, { title: "Other org" });
    const { rows } = await listBookings(workspaceId);
    expect(rows).toHaveLength(0);
  });

  it("returns paginated rows and accurate total when pagination is passed", async () => {
    for (let i = 0; i < 15; i++) {
      await seedBooking(workspaceId, { startAt: days(i + 1) });
    }

    const page1 = await listBookings(workspaceId, {}, { page: 1, limit: 10 });
    expect(page1.rows).toHaveLength(10);
    expect(page1.total).toBe(15);

    const page2 = await listBookings(workspaceId, {}, { page: 2, limit: 10 });
    expect(page2.rows).toHaveLength(5);
    expect(page2.total).toBe(15);
  });

  it("returns total matching the filter, not the page size", async () => {
    await seedBooking(workspaceId, { status: "booked", startAt: days(1) });
    await seedBooking(workspaceId, { status: "booked", startAt: days(2) });
    await seedBooking(workspaceId, { status: "completed", startAt: days(3) });

    const { rows, total } = await listBookings(
      workspaceId,
      { status: "booked" },
      { page: 1, limit: 1 }
    );
    expect(rows).toHaveLength(1);
    expect(total).toBe(2);
  });

  describe("includePast / server-side past filter", () => {
    it("excludes fully-past bookings by default (includePast not set)", async () => {
      // Past booking: lastSessionEnd was 5 days ago
      await seedBooking(workspaceId, { startAt: days(-5), title: "Past Event" });
      // Future booking
      await seedBooking(workspaceId, { startAt: days(3), title: "Future Event" });

      const { rows, total } = await listBookings(workspaceId, {}, { page: 1, limit: 10 });
      expect(total).toBe(1);
      expect(rows).toHaveLength(1);
      expect(rows[0].title).toBe("Future Event");
    });

    it("includes past bookings when includePast is true", async () => {
      await seedBooking(workspaceId, { startAt: days(-5), title: "Past Event" });
      await seedBooking(workspaceId, { startAt: days(3), title: "Future Event" });

      const { rows, total } = await listBookings(
        workspaceId,
        { includePast: true },
        { page: 1, limit: 10 }
      );
      expect(total).toBe(2);
      expect(rows).toHaveLength(2);
    });

    it("page 1 is NOT empty when rows exist and includePast is false", async () => {
      // Seed 12 future bookings — without the server-side filter page 1 would
      // be wrong if any past rows sneaked in. With the filter, page 1 must
      // contain future rows.
      for (let i = 1; i <= 12; i++) {
        await seedBooking(workspaceId, { startAt: days(i), title: `Future ${i}` });
      }
      // A past booking that would have been on page 1 before the fix
      await seedBooking(workspaceId, { startAt: days(-2), title: "Past noise" });

      const { rows, total } = await listBookings(workspaceId, {}, { page: 1, limit: 10 });
      expect(total).toBe(12); // past booking excluded from count
      expect(rows).toHaveLength(10);
      // All rows on page 1 must be future
      for (const r of rows) {
        expect(r.title).toMatch(/^Future/);
      }
    });

    it("total reflects the filtered set (not raw count) so pagination is accurate", async () => {
      for (let i = 1; i <= 5; i++) {
        await seedBooking(workspaceId, { startAt: days(-i), title: `Past ${i}` });
      }
      for (let i = 1; i <= 3; i++) {
        await seedBooking(workspaceId, { startAt: days(i), title: `Future ${i}` });
      }

      const { total } = await listBookings(workspaceId, {}, { page: 1, limit: 10 });
      expect(total).toBe(3); // only 3 future bookings
    });

    it("never leaks another workspace's past bookings", async () => {
      await seedBooking(otherWorkspaceId, { startAt: days(-1), title: "Other past" });
      await seedBooking(workspaceId, { startAt: days(1), title: "Mine future" });

      const { rows } = await listBookings(workspaceId, { includePast: true });
      expect(rows).toHaveLength(1);
      expect(rows[0].title).toBe("Mine future");
    });

    it("default-on caller filters (includeCancelled: true, includePast: true) return cancelled + past rows with no lastSessionEnd bound", async () => {
      // Mirrors the page/export callers' derivation from an absent URL param.
      await seedBooking(workspaceId, { status: "cancelled", startAt: days(-5), title: "Past Cancelled" });
      await seedBooking(workspaceId, { status: "booked", startAt: days(3), title: "Future Booked" });

      const { rows, total } = await listBookings(workspaceId, {
        includeCancelled: true,
        includePast: true,
      });
      expect(total).toBe(2);
      expect(rows.map((r) => r.title).sort()).toEqual(["Future Booked", "Past Cancelled"]);
    });
  });

  describe("team scoping (member visibility)", () => {
    it("owner (teamIds undefined) sees bookings across all teams", async () => {
      await seedBooking(workspaceId, { teamId: teamA });
      await seedBooking(workspaceId, { teamId: teamB });
      const { rows } = await listBookings(workspaceId);
      expect(rows).toHaveLength(2);
    });

    it("restricts to the given teams when teamIds is provided", async () => {
      await seedBooking(workspaceId, { teamId: teamA, title: "A work" });
      await seedBooking(workspaceId, { teamId: teamB, title: "B work" });
      const { rows } = await listBookings(workspaceId, { teamIds: [String(teamA)] });
      expect(rows).toHaveLength(1);
      expect(rows[0].title).toBe("A work");
    });

    it("matches NOTHING for an empty teamIds array (member with no teams — fail closed)", async () => {
      await seedBooking(workspaceId, { teamId: teamA });
      await seedBooking(workspaceId, { teamId: teamB });
      const { rows, total } = await listBookings(workspaceId, { teamIds: [] });
      expect(rows).toHaveLength(0);
      expect(total).toBe(0);
    });

    it("combines team scope with workspace isolation", async () => {
      await seedBooking(workspaceId, { teamId: teamA });
      await seedBooking(otherWorkspaceId, { teamId: teamA });
      const { rows } = await listBookings(workspaceId, { teamIds: [String(teamA)] });
      expect(rows).toHaveLength(1);
    });
  });
});

describe("getBookingActivity", () => {
  it("returns booking-scoped activity sorted newest first", async () => {
    const b = await seedBooking(workspaceId);
    await ActivityLog.create({
      workspaceId,
      actorUserId: "user_1",
      entity: "booking",
      entityId: b._id,
      action: "created",
    });
    await ActivityLog.create({
      workspaceId,
      actorUserId: "user_1",
      entity: "booking",
      entityId: b._id,
      action: "updated",
    });
    // Noise: different entity + different workspace
    await ActivityLog.create({
      workspaceId,
      actorUserId: "user_1",
      entity: "client",
      entityId: clientId,
      action: "created",
    });
    await ActivityLog.create({
      workspaceId: otherWorkspaceId,
      actorUserId: "user_x",
      entity: "booking",
      entityId: b._id,
      action: "created",
    });

    const log = await getBookingActivity(workspaceId, b._id);
    expect(log).toHaveLength(2);
    expect(log[0].action).toBe("updated");
    expect(log[1].action).toBe("created");
  });
});

describe("listBookings range filter", () => {
  const H = 3_600_000;
  const rangeStart = new Date("2026-10-01T00:00:00Z");
  const rangeEnd = new Date("2026-11-01T00:00:00Z");

  async function seedSpan(title: string, startAt: Date, endAt: Date, wid = workspaceId) {
    return Booking.create({
      workspaceId: wid,
      teamId: teamA,
      clientId,
      clientName: "C",
      title,
      status: "booked",
      sessions: [{ startAt, endAt }],
      firstSessionStart: startAt,
      lastSessionEnd: endAt,
      location: { address: "" },
      amount: { total: 1, deposit: 0, currency: "PHP" },
    });
  }

  it("returns only bookings overlapping the range (incl. straddling/overnight), tenant-scoped", async () => {
    const at = (iso: string) => new Date(iso);
    await seedSpan("inside", at("2026-10-10T09:00:00Z"), at("2026-10-10T17:00:00Z"));
    await seedSpan("straddle-start", at("2026-09-30T20:00:00Z"), at("2026-10-01T04:00:00Z"));
    await seedSpan("straddle-end", at("2026-10-31T20:00:00Z"), new Date(rangeEnd.getTime() + 4 * H));
    await seedSpan("before", at("2026-09-01T09:00:00Z"), at("2026-09-01T17:00:00Z"));
    await seedSpan("after", at("2026-11-05T09:00:00Z"), at("2026-11-05T17:00:00Z"));
    await seedSpan("other-ws", at("2026-10-10T09:00:00Z"), at("2026-10-10T17:00:00Z"), otherWorkspaceId);

    const { rows } = await listBookings(workspaceId, {
      includePast: true,
      range: { start: rangeStart, end: rangeEnd },
    });
    expect(rows.map((r) => r.title).sort()).toEqual(["inside", "straddle-end", "straddle-start"]);
  });
});
