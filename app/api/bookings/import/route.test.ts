import { describe, it, expect, beforeAll, afterAll, beforeEach, vi, type MockInstance } from "vitest";
import { Types } from "mongoose";
import {
  startInMemoryMongo,
  stopInMemoryMongo,
  clearCollections,
} from "@/test-utils/mongo";
import { Booking, Client, Transaction, Team, ActivityLog, User, TeamMembership } from "@/lib/db/models";
import { BookingImportJob } from "@/lib/db/models/BookingImportJob";
import { BookingImportJobItem } from "@/lib/db/models/BookingImportJobItem";
import { TEAM_COLOR_PALETTE } from "@/lib/db/models/team";
import * as clientTransactions from "@/lib/db/clientTransactions";

const WS_ID = new Types.ObjectId();
const WS_A = new Types.ObjectId();
const WS_B = new Types.ObjectId();

const afterCallbacks = vi.hoisted(() => [] as Array<() => Promise<void>>);
vi.mock("next/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/server")>();
  return { ...actual, after: (callback: () => Promise<void>) => afterCallbacks.push(callback) };
});

vi.mock("@/lib/db/mongoose", () => ({
  connectDB: async () => undefined,
}));

// requireOrg is mocked as a vi.fn() so individual tests can override the
// returned workspace context without re-importing the route module.
const mockRequireOrg = vi.fn();
vi.mock("@/lib/auth/requireOrg", () => ({
  requireOrg: (...args: unknown[]) => mockRequireOrg(...args),
}));

function makeOrgCtx(wsId: Types.ObjectId) {
  return {
    userId: "user_test",
    role: "owner" as const,
    workspace: { _id: wsId, currency: "PHP", name: "Test", slug: "t" },
  };
}

// Mutable so individual tests can simulate a specific rate or an FX outage
// (null) without touching the network. Default: same-currency freeze only.
const fx = vi.hoisted(() => ({
  resolveFxFreeze: vi.fn(async (base: string, target: string) =>
    base === target ? { rate: 1, target } : null
  ),
}));
const emit = vi.hoisted(() => vi.fn());
vi.mock("@/lib/sockets/emitDataChanged", () => ({ emitDataChanged: emit }));
const progressEmit = vi.hoisted(() => vi.fn());
vi.mock("@/lib/sockets/emitImportProgress", () => ({ emitImportProgress: progressEmit }));
const notificationSend = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("@/lib/notifications/send", () => ({ sendNotification: notificationSend }));
vi.mock("@/lib/pricing/fxRates", () => ({
  resolveFxFreeze: (base: string, target: string) => fx.resolveFxFreeze(base, target),
}));

beforeAll(async () => {
  await startInMemoryMongo();
});
afterAll(async () => {
  await stopInMemoryMongo();
});
beforeEach(async () => {
  afterCallbacks.length = 0;
  await clearCollections();
  // The limiter is a module-level Map shared by every case in this file, so
  // without this the suite exhausts its own window part-way through.
  const { __resetRateLimitForTests } = await import("@/lib/server/rateLimit");
  __resetRateLimitForTests();
  emit.mockClear();
  progressEmit.mockClear();
  notificationSend.mockClear();
  // Default: WS_ID context (mirrors the original static mock for all existing tests).
  mockRequireOrg.mockResolvedValue(makeOrgCtx(WS_ID));
  fx.resolveFxFreeze.mockReset();
  fx.resolveFxFreeze.mockImplementation(async (base: string, target: string) =>
    base === target ? { rate: 1, target } : null
  );
  // Seed default teams for all test workspaces so the route's
  // Team.findOne({ workspaceId, isDefault: true }) succeeds.
  const ownerUserId = "user_test";
  await Team.create([
    { workspaceId: WS_ID, name: "Main", color: TEAM_COLOR_PALETTE[0], isDefault: true, isActive: true, memberCount: 0, createdByWorkosUserId: ownerUserId },
    { workspaceId: WS_A, name: "Main", color: TEAM_COLOR_PALETTE[0], isDefault: true, isActive: true, memberCount: 0, createdByWorkosUserId: ownerUserId },
    { workspaceId: WS_B, name: "Main", color: TEAM_COLOR_PALETTE[0], isDefault: true, isActive: true, memberCount: 0, createdByWorkosUserId: ownerUserId },
  ]);
});

async function callImport(rows: unknown[], teamId?: string, confirmDuplicates?: boolean) {
  const { POST } = await import("./route");
  const body: Record<string, unknown> = { rows };
  if (teamId !== undefined) body.teamId = teamId;
  // Default true so the many tests predating the confirm step still commit;
  // the two that exercise the warning pass it explicitly.
  body.confirmDuplicates = confirmDuplicates ?? true;
  const req = new Request("http://localhost/api/bookings/import", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return POST(req);
}

async function callBackground(rows: unknown[], requestId: string, confirmDuplicates = true) {
  const { POST } = await import("./route");
  return POST(new Request("http://localhost/api/bookings/import", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ rows, requestId, background: true, confirmDuplicates }),
  }));
}

async function getJob(jobId: string) {
  const { GET } = await import("./route");
  return GET(new Request(`http://localhost/api/bookings/import?jobId=${jobId}`));
}

const VALID_ROW = {
  title: "Smith Wedding",
  clientName: "Jane Smith",
  clientEmail: "jane@example.com",
  startAt: "2026-06-15T09:00:00.000Z",
  eventType: "wedding",
  status: "booked",
  amountTotal: 50000,
  amountDeposit: 10000,
  currency: "PHP",
};

describe("background booking import jobs", () => {
  const requestId = "00000000-0000-4000-8000-000000000001";

  it("returns promptly, records progress, and completes after the response", async () => {
    const start = await callBackground([VALID_ROW], requestId);
    expect(start.status).toBe(202);
    const { jobId } = await start.json();
    expect(await Booking.countDocuments({ workspaceId: WS_ID })).toBe(0);
    expect(await BookingImportJobItem.countDocuments({ workspaceId: WS_ID, jobId })).toBe(1);
    expect((await (await getJob(jobId)).json()).job.doneGroups).toBe(0);

    const run = afterCallbacks.shift();
    expect(run).toBeDefined();
    await run!();

    const status = await (await getJob(jobId)).json();
    expect(status.job.status).toBe("completed");
    expect(status.job.doneGroups).toBe(1);
    expect(status.job.result.created).toBe(1);
    expect(status.job.result.errors).toEqual([]);
    expect(await Booking.countDocuments({ workspaceId: WS_ID })).toBe(1);
    expect(progressEmit).toHaveBeenCalledWith("user_test", expect.objectContaining({
      jobId, status: "completed", doneGroups: 1, totalGroups: 1,
    }));
  });

  it("returns the same job for a repeated request ID without writing twice", async () => {
    const first = await callBackground([VALID_ROW], requestId);
    const second = await callBackground([VALID_ROW], requestId);
    expect((await second.json()).jobId).toBe((await first.json()).jobId);
    expect(await BookingImportJob.countDocuments({ workspaceId: WS_ID })).toBe(1);
    expect(afterCallbacks).toHaveLength(1);
    await afterCallbacks.shift()!();
    expect(await Booking.countDocuments({ workspaceId: WS_ID })).toBe(1);
  });

  it("allows only one active job per workspace and blocks a synchronous import beside it", async () => {
    const first = await callBackground([VALID_ROW], requestId);
    expect(first.status).toBe(202);
    const { jobId } = await first.json();
    const second = await callBackground(
      [{ ...VALID_ROW, title: "Another event", clientEmail: "another@example.test" }],
      "00000000-0000-4000-8000-000000000002"
    );
    expect(second.status).toBe(409);
    expect((await second.json()).jobId).toBe(jobId);
    const direct = await callImport([VALID_ROW]);
    expect(direct.status).toBe(409);
    expect(await Booking.countDocuments({ workspaceId: WS_ID })).toBe(0);
  });

  it("stores per-group validation errors and successful writes in one final result", async () => {
    const start = await callBackground(
      [VALID_ROW, { ...VALID_ROW, title: "Bad", clientName: "", clientEmail: "bad@example.test" }],
      requestId
    );
    const { jobId } = await start.json();
    await afterCallbacks.shift()!();
    const status = await (await getJob(jobId)).json();
    expect(status.job.result.created).toBe(1);
    expect(status.job.result.skipped).toBe(1);
    expect(status.job.result.errors).toHaveLength(1);
    expect(status.job.result.errors[0].index).toBe(1);
    expect(await BookingImportJobItem.countDocuments({ workspaceId: WS_ID, jobId, status: "done" })).toBe(2);
    expect(await Booking.countDocuments({ workspaceId: WS_ID })).toBe(1);
  });

  it("does not enqueue a duplicate file before the owner confirms", async () => {
    await callImport([VALID_ROW]);
    const response = await callBackground([VALID_ROW], requestId, false);
    expect((await response.json()).needsConfirmation).toBe(true);
    expect(await BookingImportJob.countDocuments({ workspaceId: WS_ID })).toBe(0);
  });

  it("resumes a completed group without duplicating its booking", async () => {
    const start = await callBackground([VALID_ROW], requestId);
    const { jobId } = await start.json();
    await afterCallbacks.shift()!();
    await BookingImportJob.updateOne(
      { _id: jobId, workspaceId: WS_ID },
      { $set: { status: "running", active: true, result: null, leaseUntil: new Date(0), rows: [VALID_ROW] } }
    );

    const status = await getJob(jobId);
    expect(status.status).toBe(200);
    expect(afterCallbacks).toHaveLength(1);
    await afterCallbacks.shift()!();
    const recovered = await (await getJob(jobId)).json();
    expect(recovered.job.status).toBe("completed");
    expect(recovered.job.result.created).toBe(1);
    expect(await Booking.countDocuments({ workspaceId: WS_ID })).toBe(1);
    expect(await ActivityLog.countDocuments({ workspaceId: WS_ID, entity: "booking" })).toBe(1);
  });

  it("gives rows sharing a client key one client, even when the job resumes halfway", async () => {
    const lesson = (day: number, clientKey: string) => ({
      title: "Piano", clientName: "Maria", clientKey, startAt: `2026-06-${day}T09:00:00.000Z`,
    });
    const rows = [lesson(15, "1:Maria"), lesson(22, "1:Maria"), lesson(23, "2:Maria")];
    const start = await callBackground(rows, requestId);
    const { jobId } = await start.json();
    await afterCallbacks.shift()!();
    const clients = () => Client.countDocuments({ workspaceId: WS_ID, name: "Maria" });
    expect(await clients()).toBe(2);

    // Pretend the worker died before the second date was written.
    await Booking.deleteOne({ workspaceId: WS_ID, firstSessionStart: new Date(rows[1].startAt) });
    await BookingImportJobItem.updateOne({ workspaceId: WS_ID, jobId, groupIndex: 1 }, { $set: { status: "pending", outcome: null } });
    await BookingImportJob.updateOne(
      { _id: jobId, workspaceId: WS_ID },
      { $set: { status: "running", active: true, result: null, leaseUntil: new Date(0), rows } }
    );
    await getJob(jobId);
    await afterCallbacks.shift()!();
    const bookings = await Booking.find({ workspaceId: WS_ID }).sort({ firstSessionStart: 1 }).lean();
    expect(bookings).toHaveLength(3);
    expect(String(bookings[1].clientId)).toBe(String(bookings[0].clientId));
    expect(String(bookings[2].clientId)).not.toBe(String(bookings[0].clientId));
    expect(await clients()).toBe(2);
  });

  it("keeps another workspace from reading a job", async () => {
    const start = await callBackground([VALID_ROW], requestId);
    const { jobId } = await start.json();
    mockRequireOrg.mockResolvedValueOnce(makeOrgCtx(WS_B));
    const response = await getJob(jobId);
    expect(response.status).toBe(404);
  });

  it("schedules an expired job through the protected recovery endpoint", async () => {
    const start = await callBackground([VALID_ROW], requestId);
    const { jobId } = await start.json();
    afterCallbacks.length = 0; // Simulate losing the original after() callback on restart.
    const previous = process.env["GALLURIO_IMPORT_RECOVERY_TOKEN"];
    process.env["GALLURIO_IMPORT_RECOVERY_TOKEN"] = "test-recovery-token";
    try {
      const { GET } = await import("@/app/api/cron/import-recovery/route");
      const denied = await GET(new Request("http://localhost/api/cron/import-recovery"));
      expect(denied.status).toBe(401);
      const wrong = await GET(new Request("http://localhost/api/cron/import-recovery", {
        headers: { authorization: "Bearer wrong-token" },
      }));
      expect(wrong.status).toBe(401);
      const recovered = await GET(new Request("http://localhost/api/cron/import-recovery", {
        headers: { authorization: "Bearer test-recovery-token" },
      }));
      expect(recovered.status).toBe(200);
      expect((await recovered.json()).scheduled).toBe(1);
      expect(afterCallbacks).toHaveLength(1);
      await afterCallbacks.shift()!();
      expect((await (await getJob(jobId)).json()).job.status).toBe("completed");
      expect(await Booking.countDocuments({ workspaceId: WS_ID })).toBe(1);
    } finally {
      if (previous === undefined) delete process.env["GALLURIO_IMPORT_RECOVERY_TOKEN"];
      else process.env["GALLURIO_IMPORT_RECOVERY_TOKEN"] = previous;
    }
  });

  it("notifies the initiating owner and assigned team members in-app on completion", async () => {
    const team = await Team.findOne({ workspaceId: WS_ID, isDefault: true }).lean();
    await User.create([
      { workosUserId: "user_test", email: "owner@example.test", memberships: [{ workspaceId: WS_ID, role: "owner" }] },
      { workosUserId: "member_test", email: "member@example.test", memberships: [{ workspaceId: WS_ID, role: "staff" }] },
    ]);
    await TeamMembership.create({ workspaceId: WS_ID, teamId: team!._id, workosUserId: "member_test", role: "member" });
    const start = await callBackground([VALID_ROW], requestId);
    await afterCallbacks.shift()!();
    const { jobId } = await start.json();
    expect(notificationSend).toHaveBeenCalledTimes(2);
    expect(notificationSend).toHaveBeenCalledWith(expect.objectContaining({
      type: "booking.import_completed", entityId: jobId, inAppOnly: true,
      recipients: [expect.objectContaining({ workosUserId: "user_test" })],
      vars: { importViewer: "owner" },
    }));
    expect(notificationSend).toHaveBeenCalledWith(expect.objectContaining({
      type: "booking.import_completed", entityId: jobId, inAppOnly: true,
      recipients: [expect.objectContaining({ workosUserId: "member_test" })],
      vars: { importViewer: "team" },
    }));
  });

  it("retries a missed completion notification on the recovery sweep", async () => {
    await User.create({ workosUserId: "user_test", email: "owner@example.test",
      memberships: [{ workspaceId: WS_ID, role: "owner" }] });
    notificationSend.mockRejectedValueOnce(new Error("notification database unavailable"));
    const start = await callBackground([VALID_ROW], requestId);
    const { jobId } = await start.json();
    await afterCallbacks.shift()!();
    expect((await (await getJob(jobId)).json()).job.status).toBe("completed");
    expect((await BookingImportJob.findById(jobId).lean())?.notificationPending).toBe(true);

    const previous = process.env["GALLURIO_IMPORT_RECOVERY_TOKEN"];
    process.env["GALLURIO_IMPORT_RECOVERY_TOKEN"] = "test-recovery-token";
    try {
      const { GET } = await import("@/app/api/cron/import-recovery/route");
      const response = await GET(new Request("http://localhost/api/cron/import-recovery", {
        headers: { authorization: "Bearer test-recovery-token" },
      }));
      expect((await response.json()).notifications).toBe(1);
      await afterCallbacks.shift()!();
      expect(notificationSend).toHaveBeenCalledTimes(2);
      expect((await BookingImportJob.findById(jobId).lean())?.notificationPending).toBe(false);
    } finally {
      if (previous === undefined) delete process.env["GALLURIO_IMPORT_RECOVERY_TOKEN"];
      else process.env["GALLURIO_IMPORT_RECOVERY_TOKEN"] = previous;
    }
  });

  it("distinguishes row failures from a terminal worker failure in notifications", async () => {
    await User.create({ workosUserId: "user_test", email: "owner@example.test",
      memberships: [{ workspaceId: WS_ID, role: "owner" }] });
    const partial = await callBackground([
      VALID_ROW,
      { ...VALID_ROW, title: "Missing client", clientName: "", clientEmail: "bad@example.test" },
    ], requestId);
    await afterCallbacks.shift()!();
    expect((await partial.json()).jobId).toBeTruthy();
    expect(notificationSend).toHaveBeenCalledWith(expect.objectContaining({ type: "booking.import_partial" }));

    notificationSend.mockClear();
    const start = await callBackground([{ ...VALID_ROW, title: "Second", clientEmail: "second@example.test" }],
      "00000000-0000-4000-8000-000000000002");
    const { jobId } = await start.json();
    await BookingImportJob.updateOne({ _id: jobId, workspaceId: WS_ID }, { $set: { attempts: 2 } });
    await Team.deleteMany({ workspaceId: WS_ID });
    await afterCallbacks.shift()!();
    expect((await (await getJob(jobId)).json()).job.status).toBe("failed");
    expect(notificationSend).toHaveBeenCalledWith(expect.objectContaining({ type: "booking.import_failed" }));
  });
});

describe("background import: attempts cap and data freshness", () => {
  const requestId = "00000000-0000-4000-8000-000000000001";
  const SECOND_ROW = { ...VALID_ROW, title: "Second Event", startAt: "2026-07-15T09:00:00.000Z" };

  async function sweep() {
    process.env["GALLURIO_IMPORT_RECOVERY_TOKEN"] = "test-recovery-token";
    try {
      const { GET } = await import("@/app/api/cron/import-recovery/route");
      return await GET(new Request("http://localhost/api/cron/import-recovery", {
        headers: { authorization: "Bearer test-recovery-token" },
      }));
    } finally {
      delete process.env["GALLURIO_IMPORT_RECOVERY_TOKEN"];
    }
  }

  it("never re-claims an exhausted expired job; the sweep fails and notifies it", async () => {
    await User.create({ workosUserId: "user_test", email: "owner@example.test",
      memberships: [{ workspaceId: WS_ID, role: "owner" }] });
    const { jobId } = await (await callBackground([VALID_ROW], requestId)).json();
    const run = afterCallbacks.shift()!;
    await BookingImportJob.updateOne({ _id: jobId, workspaceId: WS_ID },
      { $set: { status: "running", attempts: 3, leaseUntil: new Date(0) } });
    await run();
    expect(await Booking.countDocuments({ workspaceId: WS_ID })).toBe(0);
    expect((await BookingImportJob.findById(jobId).lean())?.attempts).toBe(3);

    const res = await sweep();
    expect(res.status).toBe(200);
    const job = await BookingImportJob.findById(jobId).lean();
    expect(job).toMatchObject({ status: "failed", active: false, lastError: "background_failed", leaseUntil: null });
    expect(afterCallbacks).toHaveLength(0);
    expect(progressEmit).toHaveBeenCalledWith("user_test", expect.objectContaining({ jobId, status: "failed" }));
    expect(notificationSend).toHaveBeenCalledWith(expect.objectContaining({ type: "booking.import_failed" }));
    expect((await BookingImportJob.findById(jobId).lean())?.notificationPending).toBe(false);
  });

  it("emits bookings.imported during a run, throttled to once per window", async () => {
    // Same client forces two sequential batches; only the first may emit mid-run.
    const { jobId } = await (await callBackground([VALID_ROW, SECOND_ROW], requestId)).json();
    await afterCallbacks.shift()!();
    expect((await BookingImportJob.findById(jobId).lean())?.status).toBe("completed");
    // 1 mid-run (batch 1) + 1 terminal; batch 2 is inside the 5s window.
    expect(emit).toHaveBeenCalledTimes(2);
    expect(emit).toHaveBeenCalledWith(WS_ID.toString(), { type: "bookings.imported" });
  });

  it("emits bookings.imported when a job that already wrote then fails", async () => {
    const { jobId } = await (await callBackground([VALID_ROW], requestId)).json();
    const original = BookingImportJobItem.find.bind(BookingImportJobItem);
    const spy = vi.spyOn(BookingImportJobItem, "find").mockImplementation(((filter: Record<string, unknown>) => {
      if (!("status" in filter)) throw new Error("boom");
      return original(filter);
    }) as never);
    try {
      await afterCallbacks.shift()!();
    } finally {
      spy.mockRestore();
    }
    expect(await Booking.countDocuments({ workspaceId: WS_ID })).toBe(1);
    expect((await BookingImportJob.findById(jobId).lean())?.status).toBe("queued");
    // 1 mid-run flush + 1 from the requeue path (no completion emit happened).
    expect(emit).toHaveBeenCalledTimes(2);
  });
});

describe("POST /api/bookings/import — file preview", () => {
  async function callPreview(file: Blob, filename: string) {
    const { POST } = await import("./route");
    const form = new FormData();
    form.append("file", file, filename);
    return POST(
      new Request("http://localhost/api/bookings/import", { method: "POST", body: form })
    );
  }

  it("accepts a multipart upload instead of rejecting it as bad JSON", async () => {
    const { rowsToXlsxBuffer } = await import("@/lib/utils/xlsx");
    const buffer = await rowsToXlsxBuffer(
      ["title", "clientName", "clientEmail", "startAt"],
      [["Garden Wedding", "Ana Cruz", "ana@example.com", "2026-06-15T01:00:00.000Z"]]
    );
    const res = await callPreview(new Blob([new Uint8Array(buffer)]), "bookings.xlsx");
    expect(res.status).toBe(200);
  });

  it("answers 400 when the multipart body carries no file part", async () => {
    // form.get("file") is null, and reading .size off it is a 500.
    const { POST } = await import("./route");
    const body = new FormData();
    body.append("notafile", "hello");
    const res = await POST(
      new Request("http://localhost/api/bookings/import", { method: "POST", body })
    );
    expect(res.status).toBe(400);
  });

  it("caps the preview at the same row limit the commit enforces", async () => {
    // Otherwise a 2MB file of minimal rows returns ~40k rows to the browser,
    // which then validates and renders every one of them.
    const header = "title,clientName,startAt\n";
    const row = "T,C,2026-06-15T01:00:00.000Z\n";
    const csv = header + row.repeat(600);
    const res = await callPreview(new Blob([csv]), "big.csv");
    expect(res.status).toBe(400);
  });

  it("reports too_many_rows with count and max", async () => {
    const csv = "title,clientName,startAt\n" + "T,C,2026-06-15T01:00:00.000Z\n".repeat(501);
    const res = await callPreview(new Blob([csv]), "big.csv");
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "too_many_rows", count: 501, max: 500 });
  });

  it("commit reports too_many_rows with count and max", async () => {
    const res = await callImport(Array.from({ length: 501 }, () => VALID_ROW));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "too_many_rows", count: 501, max: 500 });
  });

  it("decodes a latin1 CSV instead of mangling accents", async () => {
    const head = new TextEncoder().encode("title,clientName\nX,Jos");
    const bytes = new Uint8Array([...head, 0xe9, 0x20, 0x50, 0x65, 0xf1, 0x61]);
    const res = await callPreview(new Blob([bytes]), "latin.csv");
    expect((await res.json()).rows[0].clientName).toBe("José Peña");
  });

  it("rejects a non-text, non-xlsx upload as unreadable_file", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
    const res = await callPreview(new Blob([png]), "x.csv");
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("unreadable_file");
  });

  it("previews do not consume the commit rate-limit budget", async () => {
    const csv = "title,clientName\nT,C\n";
    for (let i = 0; i < 10; i++) {
      expect((await callPreview(new Blob([csv]), "a.csv")).status).toBe(200);
    }
    const res = await callImport([VALID_ROW]);
    expect(res.status).not.toBe(429);
  });

  it("429 carries a seconds retry hint", async () => {
    const csv = "title,clientName\nT,C\n";
    let res!: Response;
    for (let i = 0; i < 31; i++) res = await callPreview(new Blob([csv]), "a.csv");
    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body.error).toBe("rate_limited");
    expect(body.seconds).toBeGreaterThanOrEqual(1);
    expect(body.seconds).toBeLessThanOrEqual(300);
  });

  it("rejects an oversized upload before parsing it", async () => {
    // exceljs decompresses in memory, so the byte cap has to bite BEFORE the
    // parse — that is the actual defense against a zip bomb.
    const huge = new Blob([new Uint8Array(2_000_001)]);
    const res = await callPreview(huge, "bookings.xlsx");
    expect(res.status).toBe(413);
    expect((await res.json()).error).toBe("import_too_large");
  });

  it("answers 400 rather than 500 on a truncated zip", async () => {
    const res = await callPreview(
      new Blob([new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00])]),
      "x.xlsx"
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("unreadable_file");
  });

  it("parses the uploaded XLSX into rows and writes nothing", async () => {
    // The preview is a dry run, so a malformed file can never half-write.
    const { rowsToXlsxBuffer } = await import("@/lib/utils/xlsx");
    const buffer = await rowsToXlsxBuffer(
      ["title", "clientName", "clientEmail", "startAt"],
      [["Garden Wedding", "Ana Cruz", "ana@example.com", "2026-06-15T01:00:00.000Z"]]
    );

    const res = await callPreview(new Blob([new Uint8Array(buffer)]), "bookings.xlsx");
    const body = await res.json();

    expect(body.rows).toHaveLength(1);
    expect(body.rows[0].title).toBe("Garden Wedding");
    expect(await Booking.countDocuments({ workspaceId: WS_ID })).toBe(0);
  });
});

describe("POST /api/bookings/import — booking_id round-trip", () => {
  it("regroups rows sharing a booking_id into one updated multi-session booking", async () => {
    // This is the round-trip contract: an exported two-session booking comes
    // back as ONE updated booking, not two new single-session duplicates.
    const client = await Client.create({
      workspaceId: WS_ID,
      name: "Jane Smith",
      email: "jane@example.com",
      source: "manual",
    });
    const existing = await Booking.create({
      workspaceId: WS_ID,
      clientId: client._id,
      clientName: "Jane Smith",
      title: "Old Title",
      status: "booked",
      // Matches VALID_ROW: a real exported row carries the stored amounts back
      // unchanged, so this exercises session regrouping and nothing else.
      amount: { total: 50000, deposit: 10000, currency: "PHP" },
      sessions: [
        {
          startAt: new Date("2026-06-15T09:00:00.000Z"),
          endAt: new Date("2026-06-15T17:00:00.000Z"),
        },
      ],
      firstSessionStart: new Date("2026-06-15T09:00:00.000Z"),
      lastSessionEnd: new Date("2026-06-15T17:00:00.000Z"),
    });

    const id = existing._id.toString();
    const res = await callImport([
      {
        ...VALID_ROW,
        title: "New Title",
        bookingId: id,
        sessionIndex: "1",
        // 01:00–09:00Z is 09:00–17:00 in Asia/Manila, so each session stays
        // within one workspace-local day (the route's same-day rule).
        startAt: "2026-06-16T01:00:00.000Z",
        endAt: "2026-06-16T09:00:00.000Z",
      },
      {
        ...VALID_ROW,
        title: "New Title",
        bookingId: id,
        sessionIndex: "0",
        startAt: "2026-06-15T01:00:00.000Z",
        endAt: "2026-06-15T09:00:00.000Z",
      },
    ]);

    const body = await res.json();
    expect(body.created).toBe(0);
    expect(body.updated).toBe(1);
    expect(body.shifts).toBe(2);

    expect(await Booking.countDocuments({ workspaceId: WS_ID })).toBe(1);
    const after = await Booking.findById(existing._id).lean();
    expect(after?.title).toBe("New Title");
    expect(after?.sessions).toHaveLength(2);
    // Ordered by session_index, so the derived bounds span both days.
    expect(after?.firstSessionStart.toISOString()).toBe("2026-06-15T01:00:00.000Z");
    expect(after?.lastSessionEnd.toISOString()).toBe("2026-06-16T09:00:00.000Z");
  });


  it("resolves the client by clientId when the row has no email, without duplicating", async () => {
    // Email is optional on Client, so an exported row may carry no email at
    // all. Without clientId the importer would mint a fresh client on every
    // run, which is what made repeat imports pile up duplicates.
    const client = await Client.create({
      workspaceId: WS_ID,
      name: "No Email Client",
      source: "manual",
    });

    const noEmail: Record<string, unknown> = { ...VALID_ROW };
    delete noEmail.clientEmail;
    const res = await callImport([
      { ...noEmail, clientName: "No Email Client", clientId: client._id.toString() },
    ]);

    const body = await res.json();
    expect(body.created).toBe(1);
    expect(await Client.countDocuments({ workspaceId: WS_ID })).toBe(1);

    const booking = await Booking.findOne({ workspaceId: WS_ID }).lean();
    expect(booking?.clientId.toString()).toBe(client._id.toString());
  });

  it("is idempotent: importing the same rows twice never duplicates", async () => {
    // Retry safety. The first run creates; the second sees the booking_id it
    // was given back and updates in place.
    const first = await callImport([VALID_ROW]);
    expect((await first.json()).created).toBe(1);

    const booking = await Booking.findOne({ workspaceId: WS_ID }).lean();
    const exportedRow = { ...VALID_ROW, bookingId: booking!._id.toString(), sessionIndex: "0" };

    const second = await callImport([exportedRow]);
    const body = await second.json();
    expect(body.created).toBe(0);
    expect(body.updated).toBe(1);

    expect(await Booking.countDocuments({ workspaceId: WS_ID })).toBe(1);
    expect(await Client.countDocuments({ workspaceId: WS_ID })).toBe(1);
  });

  it("rolls the booking update back when the audit entry fails", async () => {
    // Every other write path on this branch is transactional. Here the update
    // and its ActivityLog were two independent writes, so a failure between
    // them mutated the booking with no audit trail while reporting an error.
    await callImport([VALID_ROW]);
    const booking = await Booking.findOne({ workspaceId: WS_ID }).lean();

    const spy = vi
      .spyOn(ActivityLog, "create")
      .mockRejectedValueOnce(new Error("audit write failed") as never);
    try {
      await callImport([
        { ...VALID_ROW, title: "Renamed", bookingId: booking!._id.toString(), sessionIndex: "0" },
      ]);
    } finally {
      spy.mockRestore();
    }

    const after = await Booking.findById(booking!._id).lean();
    expect(after?.title).toBe("Smith Wedding");
  });

  it("refuses an amount edit rather than reporting success and ignoring it", async () => {
    // The update path deliberately never $sets amounts — they are ledger-linked.
    // Reporting `updated` while discarding the change tells the user their edit
    // landed when it did not.
    await callImport([VALID_ROW]);
    const booking = await Booking.findOne({ workspaceId: WS_ID }).lean();

    const res = await callImport([
      { ...VALID_ROW, bookingId: booking!._id.toString(), sessionIndex: "0", amountTotal: 99999 },
    ]);
    const body = await res.json();

    expect(body.updated).toBe(0);
    expect(body.errors[0].message).toMatch(/amount/i);

    const after = await Booking.findById(booking!._id).lean();
    expect(after?.amount?.total).toBe(50000);
  });

  it("counts skipped ROWS while errors counts problems", async () => {
    // A 2-row group that fails is one error but two unwritten rows; reporting
    // skipped=1 would under-report what the user has to fix. Uses a 24-hex id
    // that does not exist — a non-hex value is now a legal grouping key.
    const missing = new Types.ObjectId().toHexString();
    const res = await callImport([
      { ...VALID_ROW, bookingId: missing, sessionIndex: "0" },
      { ...VALID_ROW, bookingId: missing, sessionIndex: "1" },
    ]);
    const body = await res.json();
    expect(body.errors).toHaveLength(1);
    expect(body.skipped).toBe(2);
  });

  it("rate-limits repeated imports per workspace", async () => {
    const { rateLimit } = await import("@/lib/server/rateLimit");
    // Exhaust the window the route uses, then confirm the next call is refused.
    for (let n = 0; n < 10; n++) {
      rateLimit(`bookings:import:${WS_ID.toString()}`, { limit: 10, windowMs: 300_000 });
    }
    const res = await callImport([VALID_ROW]);
    expect(res.status).toBe(429);
    expect((await res.json()).error).toBe("rate_limited");
  });

  it("refuses a booking_id owned by another workspace and writes nothing", async () => {
    // A booking_id arrives from a user-supplied file. Updating on it without
    // re-checking ownership would be a cross-tenant write.
    const foreignClient = await Client.create({
      workspaceId: WS_B,
      name: "Other Co Client",
      source: "manual",
    });
    const foreign = await Booking.create({
      workspaceId: WS_B,
      clientId: foreignClient._id,
      clientName: "Other Co Client",
      title: "Untouchable",
      status: "booked",
      sessions: [
        {
          startAt: new Date("2026-06-15T09:00:00.000Z"),
          endAt: new Date("2026-06-15T17:00:00.000Z"),
        },
      ],
      firstSessionStart: new Date("2026-06-15T09:00:00.000Z"),
      lastSessionEnd: new Date("2026-06-15T17:00:00.000Z"),
    });

    // Caller is WS_ID (see beforeEach), targeting WS_B's booking.
    const res = await callImport([{ ...VALID_ROW, bookingId: foreign._id.toString() }]);
    const body = await res.json();

    expect(body.created).toBe(0);
    expect(body.updated).toBe(0);
    expect(body.errors[0].message).toContain("booking_not_found_in_workspace");

    // The foreign booking is untouched and nothing leaked into the caller's workspace.
    const after = await Booking.findById(foreign._id).lean();
    expect(after?.title).toBe("Untouchable");
    expect(await Booking.countDocuments({ workspaceId: WS_ID })).toBe(0);
  });

  it("refuses a booking_id that addresses an inquiry draft and leaves it untouched", async () => {
    // Promoting a draft belongs to the approve flow (transaction + conflict
    // checks); a CSV row must not be able to flip it to booked.
    const client = await Client.create({ workspaceId: WS_ID, name: "Jane Smith", source: "manual" });
    const draft = await Booking.create({
      workspaceId: WS_ID,
      clientId: client._id,
      clientName: "Jane Smith",
      title: "Pending Inquiry",
      status: "draft",
      sessions: [
        {
          startAt: new Date("2026-06-15T09:00:00.000Z"),
          endAt: new Date("2026-06-15T17:00:00.000Z"),
        },
      ],
      firstSessionStart: new Date("2026-06-15T09:00:00.000Z"),
      lastSessionEnd: new Date("2026-06-15T17:00:00.000Z"),
    });

    const res = await callImport([{ ...VALID_ROW, bookingId: draft._id.toString() }]);
    const body = await res.json();

    expect(body.updated).toBe(0);
    expect(body.errors[0].message).toContain("booking_not_found_in_workspace");
    const after = await Booking.findById(draft._id).lean();
    expect(after?.status).toBe("draft");
    expect(after?.title).toBe("Pending Inquiry");
    expect(after?.bookedAt ?? null).toBeNull();
  });

  async function seedBooked(bookedAt: Date | null) {
    const client = await Client.create({ workspaceId: WS_ID, name: "Jane Smith", source: "manual" });
    return Booking.create({
      workspaceId: WS_ID,
      clientId: client._id,
      clientName: "Jane Smith",
      title: "Old Title",
      status: "booked",
      bookedAt,
      amount: { total: 50000, deposit: 10000, currency: "PHP" },
      sessions: [
        {
          startAt: new Date("2026-06-15T09:00:00.000Z"),
          endAt: new Date("2026-06-15T17:00:00.000Z"),
        },
      ],
      firstSessionStart: new Date("2026-06-15T09:00:00.000Z"),
      lastSessionEnd: new Date("2026-06-15T17:00:00.000Z"),
    });
  }

  it("stamps bookedAt on an updated booking that has none", async () => {
    const existing = await seedBooked(null);
    await callImport([{ ...VALID_ROW, bookingId: existing._id.toString() }]);
    const after = await Booking.findById(existing._id).lean();
    expect(after?.bookedAt).toBeInstanceOf(Date);
  });

  it("keeps an already-stamped bookedAt on update", async () => {
    const stamped = new Date("2026-01-02T03:04:05.000Z");
    const existing = await seedBooked(stamped);
    await callImport([{ ...VALID_ROW, bookingId: existing._id.toString() }]);
    const after = await Booking.findById(existing._id).lean();
    expect(after?.bookedAt?.toISOString()).toBe(stamped.toISOString());
  });
});

describe("POST /api/bookings/import", () => {
  it("creates a booking and client for a valid row", async () => {
    const mainTeam = await Team.findOne({ workspaceId: WS_ID, isDefault: true }).lean();
    const res = await callImport([VALID_ROW]);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.created).toBe(1);
    expect(body.errors).toHaveLength(0);

    const booking = await Booking.findOne({ workspaceId: WS_ID }).lean();
    expect(booking?.title).toBe("Smith Wedding");
    expect(booking?.status).toBe("booked");
    expect(booking?.teamId?.toString()).toBe(mainTeam!._id.toString());

    const client = await Client.findOne({ workspaceId: WS_ID }).lean();
    expect(client?.email).toBe("jane@example.com");
    expect(client?.source).toBe("import");
  });

  it("stamps bookedAt on an imported non-draft booking", async () => {
    await callImport([VALID_ROW]);
    const booking = await Booking.findOne({ workspaceId: WS_ID }).lean();
    expect(booking?.bookedAt).toBeInstanceOf(Date);
  });

  it("emits bookings.imported once after a successful import", async () => {
    await callImport([VALID_ROW]);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith(String(WS_ID), { type: "bookings.imported" });
  });

  it("does not emit when every row fails", async () => {
    const missing = new Types.ObjectId().toHexString();
    await callImport([{ ...VALID_ROW, bookingId: missing, sessionIndex: "0" }]);
    expect(emit).not.toHaveBeenCalled();
  });

  it("strips the exporter's formula guard so a round-trip is lossless", async () => {
    // The exporter writes "'=SUM(1)" so a spreadsheet cannot execute it. Import
    // must remove that apostrophe, or every export/import cycle corrupts the
    // value the user actually typed.
    await callImport([{ ...VALID_ROW, title: "'=SUM(1) Wedding" }]);

    const booking = await Booking.findOne({ workspaceId: WS_ID }).lean();
    expect(booking?.title).toBe("=SUM(1) Wedding");
  });

  it("writes clientPhone onto a client it creates", async () => {
    // The column is exported, aliased, schema-parsed and tested — but the route
    // never read it, so exporting and re-importing dropped every phone number.
    await callImport([{ ...VALID_ROW, clientPhone: "+63 917 555 0142" }]);

    const client = await Client.findOne({ workspaceId: WS_ID }).lean();
    expect(client?.phone).toBe("+63 917 555 0142");
  });

  it("fills a matched client's empty phone but never overwrites one", async () => {
    const existing = await Client.create({
      workspaceId: WS_ID,
      name: "Jane Smith",
      email: "jane@example.com",
      phone: null,
      source: "manual",
    });

    await callImport([{ ...VALID_ROW, clientPhone: "+63 917 555 0142" }]);
    expect((await Client.findById(existing._id).lean())?.phone).toBe("+63 917 555 0142");

    await callImport([
      { ...VALID_ROW, title: "Second", clientPhone: "+63 900 000 0000" },
    ]);
    // Already set — a stale sheet must not clobber the CRM value.
    expect((await Client.findById(existing._id).lean())?.phone).toBe("+63 917 555 0142");
  });

  it("groups rows under a non-id booking_id into ONE new multi-session booking", async () => {
    // Hand-authored files have no booking ids, so without this a three-day
    // wedding imports as three unrelated bookings with no way to say otherwise.
    const res = await callImport([
      { ...VALID_ROW, bookingId: "grp-alonzo", sessionIndex: "0", startAt: "2026-06-15T01:00:00.000Z", endAt: "2026-06-15T09:00:00.000Z" },
      { ...VALID_ROW, bookingId: "grp-alonzo", sessionIndex: "1", startAt: "2026-06-16T01:00:00.000Z", endAt: "2026-06-16T09:00:00.000Z" },
    ]);
    const body = await res.json();
    expect(body.errors).toHaveLength(0);
    expect(body.created).toBe(1);

    const bookings = await Booking.find({ workspaceId: WS_ID }).lean();
    expect(bookings).toHaveLength(1);
    expect(bookings[0].sessions).toHaveLength(2);
  });

  it("imports the payments column the exporter writes, and projects the paid ones", async () => {
    // Export emits JSON.stringify(booking.payments). Reading it back is what
    // lets a re-import carry a booking's real payment lines, not just a deposit.
    const payments = JSON.stringify([
      { title: "Balance", price: 40000, status: "paid", method: "remit", paidAt: "2026-06-20T00:00:00.000Z" },
    ]);
    const res = await callImport([
      { ...VALID_ROW, amountTotal: 50000, amountDeposit: 10000, payments },
    ]);
    expect((await res.json()).created).toBe(1);

    const booking = await Booking.findOne({ workspaceId: WS_ID }).lean();
    expect(booking?.payments).toHaveLength(1);
    expect(booking?.payments?.[0].price).toBe(40000);

    // A paid payment must reach the ledger, or totalSpent understates it.
    const balance = await Transaction.find({ workspaceId: WS_ID, type: "balance" }).lean();
    expect(balance).toHaveLength(1);
    expect(balance[0].amount).toBe(40000);
  });

  it("freezes the fx rate on a paid imported payment when the row currency differs from the workspace currency (PHP)", async () => {
    fx.resolveFxFreeze.mockResolvedValueOnce({ rate: 58, target: "PHP" });
    const payments = JSON.stringify([{ price: 40000, status: "paid" }]);
    const res = await callImport([
      { ...VALID_ROW, currency: "USD", amountTotal: 50000, amountDeposit: 10000, payments },
    ]);
    expect((await res.json()).created).toBe(1);
    expect(fx.resolveFxFreeze).toHaveBeenCalledWith("USD", "PHP");

    const booking = await Booking.findOne({ workspaceId: WS_ID }).lean();
    expect(booking?.payments?.[0].fxRate).toBe(58);
    expect(booking?.payments?.[0].fxTarget).toBe("PHP");
    expect(booking?.amount?.fxRate).toBe(58);
    expect(booking?.amount?.fxTarget).toBe("PHP");
  });

  it("leaves fx fields null and still imports the row when the FX rate is unavailable (outage never blocks the write)", async () => {
    fx.resolveFxFreeze.mockResolvedValueOnce(null);
    const payments = JSON.stringify([{ price: 40000, status: "paid" }]);
    const res = await callImport([
      { ...VALID_ROW, currency: "USD", amountTotal: 50000, amountDeposit: 10000, payments },
    ]);
    expect((await res.json()).created).toBe(1);

    const booking = await Booking.findOne({ workspaceId: WS_ID }).lean();
    expect(booking?.payments?.[0].fxRate ?? null).toBeNull();
    expect(booking?.amount?.fxRate ?? null).toBeNull();
  });

  it("assigns imported bookings to the chosen team", async () => {
    const other = await Team.create({
      workspaceId: WS_ID,
      name: "Second Shooters",
      color: TEAM_COLOR_PALETTE[1],
      isDefault: false,
      isActive: true,
      memberCount: 0,
      createdByWorkosUserId: "user_test",
    });

    const res = await callImport([VALID_ROW], String(other._id));
    expect((await res.json()).created).toBe(1);

    const booking = await Booking.findOne({ workspaceId: WS_ID }).lean();
    expect(String(booking?.teamId)).toBe(String(other._id));
  });

  it("rejects a team id belonging to another workspace", async () => {
    // teamId arrives in the request body, so it is untrusted. A foreign team
    // must fail exactly like a nonexistent one — no cross-tenant write, and no
    // existence oracle either.
    const foreign = await Team.findOne({ workspaceId: WS_A, isDefault: true }).lean();

    const res = await callImport([VALID_ROW], String(foreign!._id));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("invalid_team");
    expect(await Booking.countDocuments({ workspaceId: WS_ID })).toBe(0);
  });

  it("returns needsConfirmation and names the team when rows match existing bookings", async () => {
    // Warn, never decide. Silently skipping drops rows the owner may have meant
    // to import again; blocking stops a second team covering the same event.
    await callImport([VALID_ROW]);
    const res = await callImport([VALID_ROW], undefined, false);
    const body = await res.json();

    expect(body.needsConfirmation).toBe(true);
    expect(body.duplicates[0].title).toBe("Smith Wedding");
    expect(body.duplicates[0].teamName).toBe("Main");
    // Nothing written while the question is outstanding.
    expect(await Booking.countDocuments({ workspaceId: WS_ID })).toBe(1);
  });

  it("imports anyway once the owner confirms", async () => {
    // Confirming means "yes, I meant to" — the second copy is written, which is
    // what makes covering one event with two teams possible.
    await callImport([VALID_ROW]);
    const res = await callImport([VALID_ROW], undefined, true);
    const body = await res.json();

    expect(body.created).toBe(1);
    expect(body.errors).toHaveLength(0);
    expect(await Booking.countDocuments({ workspaceId: WS_ID })).toBe(2);
  });

  it("refuses to import a completed booking that is not fully paid", async () => {
    // isCompletionEligible requires deposit + paid payments to equal the total.
    // Import writes no payments, so a completed row with deposit < total lands
    // in a state the PATCH route would reject outright.
    const res = await callImport([
      { ...VALID_ROW, status: "completed", amountTotal: 50000, amountDeposit: 20000 },
    ]);
    const body = await res.json();

    expect(body.created).toBe(0);
    expect(body.errors[0].message).toBe("completed_booking_not_paid");
    expect(await Booking.countDocuments({ workspaceId: WS_ID })).toBe(0);
  });

  it("reuses an existing client when email matches", async () => {
    const existing = await Client.create({
      workspaceId: WS_ID,
      name: "Jane Smith",
      email: "jane@example.com",
      source: "manual",
    });

    const exists = vi.spyOn(Client, "exists");
    try {
      await callImport([VALID_ROW]);
      expect(exists).toHaveBeenCalledOnce();
    } finally {
      exists.mockRestore();
    }

    const clients = await Client.find({ workspaceId: WS_ID });
    expect(clients).toHaveLength(1);
    expect(clients[0]._id.toString()).toBe(existing._id.toString());
  });

  it("deduplicates client creation when same email appears twice in one import", async () => {
    const row2 = { ...VALID_ROW, title: "Smith Engagement" };
    await callImport([VALID_ROW, row2]);

    const clients = await Client.find({ workspaceId: WS_ID });
    expect(clients).toHaveLength(1);

    const bookings = await Booking.find({ workspaceId: WS_ID });
    expect(bookings).toHaveLength(2);
  });

  it("writes independent client batches while preserving shared-client totals", async () => {
    const rows = Array.from({ length: 16 }, (_, index) => ({
      ...VALID_ROW,
      title: `Batch booking ${index}`,
      clientName: index === 0 || index === 8 ? "Shared client" : `Client ${index}`,
      clientEmail: index === 0 || index === 8 ? "shared@example.test" : `client${index}@example.test`,
    }));
    const response = await callImport(rows);
    const body = await response.json();
    expect(body.created).toBe(16);
    expect(body.errors).toEqual([]);
    expect(await Booking.countDocuments({ workspaceId: WS_ID })).toBe(16);
    expect(await Client.countDocuments({ workspaceId: WS_ID })).toBe(15);
    const shared = await Client.findOne({ workspaceId: WS_ID, email: "shared@example.test" }).lean();
    expect(shared?.bookingsCount).toBe(2);
    expect(shared?.transactions).toHaveLength(2);
  });

  it("serializes rows that identify the same client by ID and email", async () => {
    const client = await Client.create({
      workspaceId: WS_ID,
      name: "Existing client",
      email: "existing@example.test",
      source: "manual",
    });
    const response = await callImport([
      { ...VALID_ROW, title: "First", clientId: client._id.toString(), clientEmail: "existing@example.test" },
      { ...VALID_ROW, title: "Second", clientEmail: "existing@example.test" },
    ]);
    const body = await response.json();
    expect(body.created).toBe(2);
    expect(body.errors).toEqual([]);
    const stored = await Client.findById(client._id).lean();
    expect(stored?.bookingsCount).toBe(2);
  });

  it("creates booking without client email", async () => {
    const rowWithoutEmail = { ...VALID_ROW, clientEmail: undefined };
    const res = await callImport([rowWithoutEmail]);
    const body = await res.json();
    expect(body.created).toBe(1);

    const client = await Client.findOne({ workspaceId: WS_ID }).lean();
    expect(client?.email).toBeNull();
    expect(client?.source).toBe("import");
  });

  it("skips a redundant existence read for clients created in the import transaction", async () => {
    const exists = vi.spyOn(Client, "exists");
    try {
      const res = await callImport([
        { ...VALID_ROW, title: "New client with email", clientEmail: "new@example.test" },
        { ...VALID_ROW, title: "New client without email", clientEmail: undefined },
      ]);
      const body = await res.json();
      expect(body.created).toBe(2);
      expect(body.errors).toEqual([]);
      expect(exists).not.toHaveBeenCalled();
      expect(await Client.countDocuments({ workspaceId: WS_ID })).toBe(2);
    } finally {
      exists.mockRestore();
    }
  });

  it("returns error for row missing required title", async () => {
    const noTitle = { ...VALID_ROW, title: undefined };
    const res = await callImport([noTitle]);
    const body = await res.json();
    expect(body.created).toBe(0);
    expect(body.errors).toHaveLength(1);
    expect(body.errors[0].index).toBe(0);
    expect(body.validationErrors).toBe(1);
    expect(body.serverErrors).toBe(0);
  });

  it("returns 422 when every row fails", async () => {
    const res = await callImport([{ title: "", clientName: "", startAt: "bad" }]);
    expect(res.status).toBe(422);
  });

  it("partial success: creates valid rows and reports errors for invalid ones", async () => {
    const badRow = { title: "", clientName: "X", startAt: "not-a-date" };
    const res = await callImport([VALID_ROW, badRow]);
    const body = await res.json();
    expect(body.created).toBe(1);
    expect(body.errors).toHaveLength(1);
    expect(body.errors[0].index).toBe(1);
    expect(res.status).toBe(200);
  });

  it("rejects empty rows array", async () => {
    const res = await callImport([]);
    expect(res.status).toBe(400);
  });

  it("rejects more than 500 rows", async () => {
    const rows = Array.from({ length: 501 }, () => VALID_ROW);
    const res = await callImport(rows);
    expect(res.status).toBe(400);
  });

  it("errors include kind, row, and field fields", async () => {
    const noTitle = { ...VALID_ROW, title: undefined };
    const res = await callImport([noTitle]);
    const body = await res.json();
    const err = body.errors[0];
    expect(err.kind).toBe("validation");
    expect(err.row).toBeDefined();
  });

  it("includes skipped count equal to errors length", async () => {
    const badRow = { clientName: "X", startAt: "bad-date" };
    const res = await callImport([VALID_ROW, badRow]);
    const body = await res.json();
    expect(body.skipped).toBe(body.errors.length);
    expect(body.skipped).toBe(1);
    expect(body.validationErrors).toBe(1);
    expect(body.serverErrors).toBe(0);
  });

  it("server error during recordBookingForClient: serverErrors=1, created=0, row in errors", async () => {
    let spy: MockInstance | null = null;
    try {
      spy = vi
        .spyOn(clientTransactions, "recordBookingForClient")
        .mockRejectedValueOnce(new Error("transaction aborted"));

      const res = await callImport([VALID_ROW]);
      const body = await res.json();

      expect(body.created).toBe(0);
      expect(body.validationErrors).toBe(0);
      expect(body.serverErrors).toBe(1);
      expect(body.skipped).toBe(1);
      expect(body.errors).toHaveLength(1);
      expect(body.errors[0].kind).toBe("server");
      // The raw cause stays in the server log.
      expect(body.errors[0].message).toBe("booking_save_failed");
      expect(body.errors[0].index).toBe(0);
    } finally {
      spy?.mockRestore();
    }
  });

  it("transaction abort on first row: no orphan client; second row with same email creates client cleanly", async () => {
    // Row 0 fails (recordBookingForClient rejects) → transaction aborts.
    // Row 1 has the same email. It must succeed and produce exactly one client,
    // proving the email cache was NOT poisoned by the aborted row 0.
    let spy: MockInstance | null = null;
    try {
      spy = vi
        .spyOn(clientTransactions, "recordBookingForClient")
        .mockRejectedValueOnce(new Error("simulated abort"));

      const row1 = { ...VALID_ROW, title: "Smith Engagement" };
      const res = await callImport([VALID_ROW, row1]);
      const body = await res.json();

      // Row 0 failed, row 1 succeeded.
      expect(body.created).toBe(1);
      expect(body.serverErrors).toBe(1);
      expect(body.errors[0].index).toBe(0);

      // Exactly one client must exist — created by the successful row 1.
      const clients = await Client.find({ workspaceId: WS_ID }).lean();
      expect(clients).toHaveLength(1);
      expect(clients[0].email).toBe("jane@example.com");

      // Exactly one booking must exist.
      const bookings = await Booking.find({ workspaceId: WS_ID }).lean();
      expect(bookings).toHaveLength(1);
      expect(bookings[0].title).toBe("Smith Engagement");
    } finally {
      spy?.mockRestore();
    }
  });

  it("existing client gets transaction appended and summaries bumped", async () => {
    await Client.create({
      workspaceId: WS_ID,
      name: "Jane Smith",
      email: "jane@example.com",
      source: "manual",
      totalSpent: 0,
      bookingsCount: 0,
    });

    await callImport([VALID_ROW]);

    const client = await Client.findOne({ workspaceId: WS_ID, email: "jane@example.com" }).lean();
    expect(client?.bookingsCount).toBe(1);
    expect(client?.totalSpent).toBe(10_000);
    expect(client?.transactions).toHaveLength(1);

    const tx = await Transaction.findOne({ workspaceId: WS_ID }).lean();
    expect(tx?.type).toBe("deposit");
    expect(tx?.amount).toBe(10_000);
  });

  it("duplicate email in same import results in one client with N transactions", async () => {
    const row2 = {
      ...VALID_ROW,
      title: "Smith Engagement",
      amountTotal: 30000,
      amountDeposit: 0,
    };
    await callImport([VALID_ROW, row2]);

    const client = await Client.findOne({ workspaceId: WS_ID }).lean();
    expect(client?.bookingsCount).toBe(2);
    expect(client?.transactions).toHaveLength(2);

    // Only the row with deposit > 0 creates a Transaction; zero-deposit row does not.
    const txs = await Transaction.find({ workspaceId: WS_ID });
    expect(txs).toHaveLength(1);
    expect(txs[0].type).toBe("deposit");
  });

  it("invalid row increments skipped and writes no booking or transaction", async () => {
    const res = await callImport([{ title: "", clientName: "", startAt: "bad" }]);
    const body = await res.json();
    expect(body.skipped).toBe(1);
    expect(body.created).toBe(0);

    const bookings = await Booking.find({ workspaceId: WS_ID });
    expect(bookings).toHaveLength(0);

    const txs = await Transaction.find({ workspaceId: WS_ID });
    expect(txs).toHaveLength(0);
  });

  // --- Export-only columns ride along without being interpreted ---
  //
  // These deliberately post RAW snake_case. The real client never does — the
  // parser maps booking_id -> bookingId before the row is sent — so an
  // unmapped key here must be ignored, not treated as an identity column.
  // The genuine round-trip (camelCase bookingId -> update) is covered by the
  // idempotence test above.

  it("ignores export-only columns it does not recognise", async () => {
    // payments is no longer in this set — it is read now.
    const exportRow = {
      ...VALID_ROW,
      invoiceNumber: "INV-001",
      teamName: "Main",
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const res = await callImport([exportRow]);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.created).toBe(1);
    expect(body.errors).toHaveLength(0);
  });

  it("does not persist export-only columns onto the booking document", async () => {
    await callImport([{ ...VALID_ROW, invoiceNumber: "INV-001", teamName: "Main" }]);
    const booking = await Booking.findOne({ workspaceId: WS_ID }).lean();
    // invoiceNumber is assigned by the invoice route; a sheet must not set it.
    expect(booking?.invoiceNumber ?? null).toBeNull();
  });

  it("rejects a malformed payments cell instead of dropping it", async () => {
    const res = await callImport([{ ...VALID_ROW, payments: '[{"amount":100}]' }]);
    const body = await res.json();
    expect(body.created).toBe(0);
    expect(body.errors[0].message).toMatch(/payments/i);
  });

  // --- Issue 4: timezone-aware session validation ---

  it("saves a session that crosses midnight in the workspace timezone as one booking with two sessions", async () => {
    // 2026-07-14T16:00:00Z = 2026-07-15 00:00 PHT: one UTC date, two days in Manila.
    const crossMidnightPHT = {
      ...VALID_ROW,
      startAt: "2026-07-14T15:00:00Z", // 23:00 PHT July 14
      endAt: "2026-07-14T16:30:00Z", // 00:30 PHT July 15
    };
    // Workspace timezone is Asia/Manila (FALLBACK_TZ) since the mock doesn't set it.
    const res = await callImport([crossMidnightPHT]);
    const body = await res.json();
    expect(body).toMatchObject({ created: 1, shifts: 2, errors: [] });
    const saved = await Booking.find({}).lean();
    expect(saved).toHaveLength(1);
    expect(saved[0].sessions.map((s) => [s.startAt.toISOString(), s.endAt.toISOString()])).toEqual([
      ["2026-07-14T15:00:00.000Z", "2026-07-14T15:59:00.000Z"],
      ["2026-07-14T16:00:00.000Z", "2026-07-14T16:30:00.000Z"],
    ]);
    expect(saved[0].lastSessionEnd?.toISOString()).toBe("2026-07-14T16:30:00.000Z");
  });

  it("rejects a session of 24 hours or more", async () => {
    const res = await callImport([
      { ...VALID_ROW, startAt: "2026-07-14T02:00:00Z", endAt: "2026-07-15T02:00:00Z" },
    ]);
    const body = await res.json();
    expect(body.created).toBe(0);
    expect(body.errors[0]).toMatchObject({ kind: "validation", field: "endAt" });
    expect(body.errors[0].message).toMatch(/shorter than 24 hours/i);
  });

  it("accepts a session that looks cross-midnight UTC but is same-day in workspace timezone", async () => {
    // 2026-07-14T16:00:00Z = 2026-07-15 00:00 PHT — this IS midnight boundary,
    // so use an endAt that lands well within July 15 PHT.
    // startAt: 2026-07-15T01:00:00Z = 09:00 PHT July 15
    // endAt:   2026-07-15T10:00:00Z = 18:00 PHT July 15 — same PHT day, passes.
    const sameDayPHT = {
      ...VALID_ROW,
      startAt: "2026-07-15T01:00:00Z", // 09:00 PHT July 15
      endAt: "2026-07-15T10:00:00Z", // 18:00 PHT July 15
    };
    const res = await callImport([sameDayPHT]);
    const body = await res.json();
    expect(body.created).toBe(1);
    expect(body.errors).toHaveLength(0);
  });

  it("negative amountTotal fails validation (schema enforces non-negative)", async () => {
    const refundRow = {
      ...VALID_ROW,
      amountTotal: -5000,
      amountDeposit: 0,
    };
    const res = await callImport([refundRow]);
    const body = await res.json();
    expect(body.created).toBe(0);
    expect(body.errors).toHaveLength(1);
    expect(body.errors[0].kind).toBe("validation");
    expect(body.skipped).toBe(1);
  });

  it("cross-workspace isolation: WS_B import does not contaminate WS_A client", async () => {
    // Seed workspace A with an existing Alice client.
    const aliceA = await Client.create({
      workspaceId: WS_A,
      name: "Alice",
      email: "alice@example.com",
      source: "manual",
      totalSpent: 5000,
      bookingsCount: 1,
    });

    // Switch requireOrg to return workspace B context for the import call.
    mockRequireOrg.mockResolvedValueOnce(makeOrgCtx(WS_B));

    const res = await callImport([
      {
        ...VALID_ROW,
        clientName: "Alice",
        clientEmail: "alice@example.com",
      },
    ]);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.created).toBe(1);

    // WS_A's Alice must be unchanged.
    const clientsA = await Client.find({ workspaceId: WS_A }).lean();
    expect(clientsA).toHaveLength(1);
    expect(clientsA[0]._id.toString()).toBe(aliceA._id.toString());
    expect(clientsA[0].bookingsCount ?? 1).toBe(1);

    // WS_B gets its own new client — no cross-contamination.
    const clientsB = await Client.find({ workspaceId: WS_B }).lean();
    expect(clientsB).toHaveLength(1);
    expect(clientsB[0].email).toBe("alice@example.com");
    expect(clientsB[0].workspaceId.toString()).toBe(WS_B.toString());
  });
});

describe("GET /api/bookings/import — template", () => {
  async function callTemplate(format?: string) {
    const { GET } = await import("./route");
    const url = `http://localhost/api/bookings/import${format ? `?format=${format}` : ""}`;
    return GET(new Request(url));
  }

  it("serves a CSV template that the importer itself accepts", async () => {
    const res = await callTemplate("csv");
    expect(res.status).toBe(200);
    const text = await res.text();

    // Walk the same path the dialog does: parse, auto-map, normalize. The
    // template is the one file that must need no input at all, so a mapping
    // this leaves incomplete is a bug in the auto-mapper, not in the sheet.
    const { parseCsv } = await import("@/lib/utils/csv-parse");
    const { autoMapColumns, applyMapping } = await import(
      "@/lib/bookings/import-mapping"
    );
    const parsed = parseCsv(text);
    const mapped = applyMapping(parsed.rows, autoMapColumns(parsed.headers), {
      timeZone: "Asia/Manila",
      dateOrder: "MDY",
    });
    expect(mapped.flatMap((r) => r.issues)).toEqual([]);
    const result = await callImport(mapped.map((r) => r.values));
    expect(result.status).toBe(200);
    // Two rows sharing one booking_id: one booking, two sessions.
    const body = await result.json();
    expect(body.errors).toEqual([]);
    expect(body.created).toBe(1);
    expect(body.shifts).toBe(2);
    const booking = await Booking.findOne({ workspaceId: WS_ID }).lean();
    expect(booking?.sessions).toHaveLength(2);
  });
});

describe("import review fixes", () => {
  const requestId = "00000000-0000-4000-8000-000000000001";

  it("rejects an oversized commit on content-length without reading the body", async () => {
    const { POST } = await import("./route");
    // Request strips content-length, so hand the route a minimal request-shaped object.
    const text = vi.fn(async () => JSON.stringify({ rows: [VALID_ROW] }));
    const req = {
      headers: new Headers({ "content-type": "application/json", "content-length": "8000001" }),
      text,
    } as unknown as Request;
    const res = await POST(req);
    expect(res.status).toBe(413);
    expect((await res.json()).error).toBe("import_too_large");
    expect(text).not.toHaveBeenCalled();
  });

  it("answers 413 for an xlsx whose zip directory declares a bomb-sized payload", async () => {
    const name = Buffer.from("a");
    const h = Buffer.alloc(46);
    h.writeUInt32LE(0x02014b50, 0);
    h.writeUInt32LE(60_000_000, 24);
    h.writeUInt16LE(name.length, 28);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(46 + name.length, 12);
    eocd.writeUInt32LE(4, 16); // directory starts right after the 4-byte local signature
    const zip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), h, name, eocd]);
    const { POST } = await import("./route");
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(zip)]), "bomb.xlsx");
    const res = await POST(new Request("http://localhost/api/bookings/import", { method: "POST", body: form }));
    expect(res.status).toBe(413);
    expect((await res.json()).error).toBe("import_too_large");
  });

  it("drops the source rows once a job completes", async () => {
    const { jobId } = await (await callBackground([VALID_ROW], requestId)).json();
    await afterCallbacks.shift()!();
    const raw = await BookingImportJob.collection.findOne({ _id: new Types.ObjectId(jobId) });
    expect(raw?.status).toBe("completed");
    expect(raw).not.toHaveProperty("rows");
  });

  it("drops the source rows when a job fails terminally, in both the worker and the sweep", async () => {
    const { processImportJob, runImportRecoverySweep } = await import("@/lib/bookings/import-jobs");
    const { jobId } = await (await callBackground([VALID_ROW], requestId)).json();
    await BookingImportJob.updateOne({ _id: jobId, workspaceId: WS_ID }, { $set: { attempts: 2 } });
    await Team.deleteMany({ workspaceId: WS_ID });
    await processImportJob(new Types.ObjectId(jobId));
    const failed = await BookingImportJob.collection.findOne({ _id: new Types.ObjectId(jobId) });
    expect(failed?.status).toBe("failed");
    expect(failed).not.toHaveProperty("rows");

    await Team.create({ workspaceId: WS_ID, name: "Main", color: TEAM_COLOR_PALETTE[0], isDefault: true,
      isActive: true, memberCount: 0, createdByWorkosUserId: "user_test" });
    const second = await (await callBackground([VALID_ROW], "00000000-0000-4000-8000-000000000002")).json();
    await BookingImportJob.updateOne({ _id: second.jobId, workspaceId: WS_ID },
      { $set: { status: "running", attempts: 3, leaseUntil: new Date(0) } });
    await runImportRecoverySweep();
    const swept = await BookingImportJob.collection.findOne({ _id: new Types.ObjectId(second.jobId) });
    expect(swept?.status).toBe("failed");
    expect(swept).not.toHaveProperty("rows");
  });

  it("backs a failed job off exponentially and respects it in claim, poll and sweep", async () => {
    const { processImportJob, runImportRecoverySweep } = await import("@/lib/bookings/import-jobs");
    const { jobId } = await (await callBackground([VALID_ROW], requestId)).json();
    afterCallbacks.length = 0;
    await Team.deleteMany({ workspaceId: WS_ID }); // processImportRows answers 500 -> job incomplete
    const id = new Types.ObjectId(jobId);
    const before = Date.now();
    await processImportJob(id);
    let job = await BookingImportJob.findById(id).lean();
    expect(job).toMatchObject({ status: "queued", attempts: 1 });
    expect(job!.nextAttemptAt!.getTime()).toBeGreaterThanOrEqual(before + 30_000);
    expect(job!.nextAttemptAt!.getTime()).toBeLessThan(before + 40_000);

    await processImportJob(id); // gated: not claimed
    expect((await BookingImportJob.findById(id).lean())?.attempts).toBe(1);
    await getJob(jobId);
    expect(afterCallbacks).toHaveLength(0);
    expect((await runImportRecoverySweep()).scheduled).toBe(0);

    await BookingImportJob.updateOne({ _id: id }, { $set: { nextAttemptAt: new Date(Date.now() - 1) } });
    expect((await runImportRecoverySweep()).scheduled).toBe(1);
    await processImportJob(id);
    job = await BookingImportJob.findById(id).lean();
    expect(job!.attempts).toBe(2);
    expect(job!.nextAttemptAt!.getTime()).toBeGreaterThanOrEqual(before + 60_000);
  });

  it("schedules up to 10 stuck jobs and 10 pending notifications per sweep", async () => {
    const { runImportRecoverySweep } = await import("@/lib/bookings/import-jobs");
    const base = { actorUserId: "user_test", rows: [], currency: "PHP", timezone: "UTC",
      totalGroups: 0, expiresAt: new Date(Date.now() + 86_400_000) };
    await BookingImportJob.create(Array.from({ length: 12 }, (_, i) => ({
      ...base, workspaceId: new Types.ObjectId(), requestId: `q-${i}`, status: "queued", active: true,
    })));
    await BookingImportJob.create(Array.from({ length: 12 }, (_, i) => ({
      ...base, workspaceId: WS_ID, requestId: `n-${i}`, status: "completed", active: false, notificationPending: true,
    })));
    const res = await runImportRecoverySweep();
    expect(res).toMatchObject({ scheduled: 10, notifications: 10 });
    expect(afterCallbacks).toHaveLength(20);
  });

  it("rotates a notification that keeps failing behind others", async () => {
    const { deliverPendingImportNotification } = await import("@/lib/bookings/import-jobs");
    await User.create({ workosUserId: "user_test", email: "owner@example.test",
      memberships: [{ workspaceId: WS_ID, role: "owner" }] });
    const base = { actorUserId: "user_test", rows: [], currency: "PHP", timezone: "UTC", totalGroups: 0,
      status: "completed", active: false, notificationPending: true, expiresAt: new Date(Date.now() + 86_400_000) };
    const [poison, healthy] = await BookingImportJob.create([
      { ...base, workspaceId: WS_ID, requestId: "p" },
      { ...base, workspaceId: WS_ID, requestId: "h" },
    ]);
    await BookingImportJob.updateOne({ _id: poison._id }, { $set: { updatedAt: new Date("2020-01-01") } }, { timestamps: false });
    await BookingImportJob.updateOne({ _id: healthy._id }, { $set: { updatedAt: new Date("2021-01-01") } }, { timestamps: false });
    notificationSend.mockRejectedValueOnce(new Error("boom"));
    await expect(deliverPendingImportNotification(poison._id)).rejects.toThrow("boom");
    const [first] = await BookingImportJob.find({ notificationPending: true }).sort({ updatedAt: 1 }).lean();
    expect(first._id.toString()).toBe(healthy._id.toString());
    expect((await BookingImportJob.findById(poison._id).lean())?.notificationAttempts).toBe(1);
  });

  it("holds the workspace active-job slot during a direct import and releases it after", async () => {
    let raced: Response | undefined;
    fx.resolveFxFreeze.mockImplementationOnce(async (base: string, target: string) => {
      expect(await BookingImportJob.countDocuments({ workspaceId: WS_ID, active: true })).toBe(1);
      raced = await callBackground([VALID_ROW], requestId);
      return base === target ? { rate: 1, target } : null;
    });
    const res = await callImport([VALID_ROW]);
    expect(res.status).toBe(200);
    expect(raced?.status).toBe(409);
    expect(await BookingImportJob.countDocuments({ workspaceId: WS_ID })).toBe(0);
    expect(await Booking.countDocuments({ workspaceId: WS_ID })).toBe(1);
    // Slot is free again.
    expect((await callBackground([{ ...VALID_ROW, title: "Next" }], requestId)).status).toBe(202);
  });

  it("does not expose another workspace job by requestId or as the latest job", async () => {
    await callBackground([VALID_ROW], requestId);
    const { GET } = await import("./route");
    mockRequireOrg.mockResolvedValueOnce(makeOrgCtx(WS_B));
    const byRequest = await GET(new Request(`http://localhost/api/bookings/import?requestId=${requestId}`));
    expect(byRequest.status).toBe(404);
    mockRequireOrg.mockResolvedValueOnce(makeOrgCtx(WS_B));
    const latest = await GET(new Request("http://localhost/api/bookings/import?latest=1"));
    expect((await latest.json()).job).toBeNull();
  });

  it("rolls back and stops a stale worker whose lease was taken over", async () => {
    const { processImportJob } = await import("@/lib/bookings/import-jobs");
    const { jobId } = await (await callBackground([VALID_ROW], requestId)).json();
    afterCallbacks.length = 0;
    fx.resolveFxFreeze.mockImplementationOnce(async (base: string, target: string) => {
      await BookingImportJob.updateOne({ _id: jobId }, { $set: { leaseToken: "taken-over" } });
      await BookingImportJobItem.updateMany({ jobId }, { $set: { leaseToken: "taken-over" } });
      return base === target ? { rate: 1, target } : null;
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await processImportJob(new Types.ObjectId(jobId));
      expect(errorSpy).toHaveBeenCalledWith(
        "[bookings.import] background job failed",
        expect.objectContaining({ message: "import_job_claim_lost" })
      );
    } finally {
      errorSpy.mockRestore();
    }
    expect(await Booking.countDocuments({ workspaceId: WS_ID })).toBe(0);
    expect(await Client.countDocuments({ workspaceId: WS_ID })).toBe(0);
    expect(await ActivityLog.countDocuments({ workspaceId: WS_ID })).toBe(0);
    expect(await BookingImportJob.findById(jobId).lean()).toMatchObject({ status: "running", leaseToken: "taken-over" });
  });
});
