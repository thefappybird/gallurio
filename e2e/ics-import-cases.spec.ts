import { test, expect, type Page } from "@playwright/test";
import mongoose, { type Connection, Types } from "mongoose";
import path from "node:path";

/**
 * Real imports, from the file picker to the saved records. They write, break
 * and restart things, so they only run against `scripts/e2e-throwaway.ts`.
 */
const DB = "mongodb://127.0.0.1:27217/gallurio_e2e?replicaSet=rs0";
const CONTROL = "http://127.0.0.1:3201";
const SHOTS = path.join(process.cwd(), ".driver-shots", "ics-cases");
const OWNER = (process.env.SEED_OWNER_EMAIL ?? "").toLowerCase();

test.skip(!process.env.E2E_THROWAWAY, "needs scripts/e2e-throwaway.ts");
test.use({ viewport: { width: 1280, height: 900 } });
test.setTimeout(6 * 60_000);

let db: Connection;
let ws: Types.ObjectId;
test.beforeAll(async () => {
  db = await mongoose.createConnection(DB).asPromise();
  ws = (await db.collection("workspaces").findOne({ slug: "seed-owner-demo" }))!._id as Types.ObjectId;
  // Leftovers of an earlier run (or of a failed test, which starts a new worker).
  await db.collection("bookingimportjobs").deleteMany({ workspaceId: ws });
  await db.collection("bookings").deleteMany({ workspaceId: ws, title: /^(OK|DUP|PART|HALF|NONE|NET|TAB|OTHER|CRASH|STUCK|MANY|CSV|LIMIT) / });
  await db.collection("clients").deleteMany({ workspaceId: ws, source: "import" });
});
test.afterAll(() => db?.close());

// ── calendar text ────────────────────────────────────────────────────────────

const event = (uid: string, ...lines: string[]) => ["BEGIN:VEVENT", `UID:${uid}`, ...lines, "END:VEVENT"].join("\r\n");
const calendar = (...parts: string[]) => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//test//EN", ...parts, "END:VCALENDAR", ""].join("\r\n");
const ics = (text: string, name = "calendar.ics") => ({ name, mimeType: "text/calendar", buffer: Buffer.from(text) });
/** A day relative to today, as 20270110. */
const day = (ahead: number) => new Date(Date.now() + ahead * 86_400_000).toISOString().slice(0, 10).replaceAll("-", "");
const many = (prefix: string, count: number, first = 1) =>
  calendar(...Array.from({ length: count }, (_, i) =>
    event(`${prefix}${i}`, `DTSTART:${day(first + i)}T010000Z`, `DTEND:${day(first + i)}T020000Z`, `SUMMARY:${prefix} ${i}`)));

// ── the sheet ────────────────────────────────────────────────────────────────

const sheet = (page: Page) => page.getByTestId("import-footer");
const importButton = (page: Page, count: number) => sheet(page).getByRole("button", { name: new RegExp(`^Import ${count} `) });

async function openImport(page: Page) {
  await page.goto("/bookings?view=table");
  const upload = page.getByTestId("import-upload-step");
  await expect(async () => {
    if (!(await upload.isVisible())) await page.getByRole("button", { name: /^Import/ }).first().click({ timeout: 5_000 });
    await expect(upload).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: 120_000 });
}
const choose = (page: Page, file: { name: string; mimeType: string; buffer: Buffer }) =>
  page.locator('input[type="file"]').setInputFiles(file);
const shot = (page: Page, name: string) => page.screenshot({ path: path.join(SHOTS, `${name}.png`) });

// ── the database ─────────────────────────────────────────────────────────────

const bookings = (titles: RegExp) => db.collection("bookings").find({ workspaceId: ws, title: titles }).sort({ firstSessionStart: 1, title: 1 }).toArray();
const clients = (names: RegExp) => db.collection("clients").find({ workspaceId: ws, name: names }).toArray();
const latestJob = () => db.collection("bookingimportjobs").findOne({ workspaceId: ws }, { sort: { createdAt: -1 } });
const setRule = (collection: string, validator: object) => db.db!.command({ collMod: collection, validator });

async function restartServer(page: Page) {
  await fetch(`${CONTROL}/restart`, { method: "POST" });
  await expect(async () => expect((await page.request.get("/sign-in", { timeout: 60_000 })).ok()).toBe(true)).toPass({ timeout: 90_000 });
}

test.describe("calendar import, saved for real", () => {
  test("success: every kind of event is saved as written", async ({ page }) => {
    const known = (await db.collection("clients").findOne({ workspaceId: ws, email: /@/ }))!;
    const clientsBefore = await db.collection("clients").countDocuments({ workspaceId: ws });
    const file = calendar(
      "BEGIN:VTIMEZONE", "TZID:Studio Tokyo", "BEGIN:STANDARD", "DTSTART:19700101T000000", "TZOFFSETFROM:+0900", "TZOFFSETTO:+0900", "END:STANDARD", "END:VTIMEZONE",
      event("1", "DTSTART;TZID=Asia/Manila:20280210T140000", "DTEND;TZID=Asia/Manila:20280210T200000", "SUMMARY:OK Reyes wedding",
        "ATTENDEE;CN=Ana Cruz:mailto:Ana.OK@Example.com", "LOCATION:Taal Vista\\, Tagaytay", "DESCRIPTION:Bring the long lens\\; two", "  cameras\\nSecond line 📷",
        "BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:-PT15M", "DESCRIPTION:Reminder", "END:VALARM"),
      event("2", "DTSTART;TZID=Studio Tokyo:20280211T090000", "DTEND;TZID=Studio Tokyo:20280211T110000", "SUMMARY:OK file zone"),
      event("3", "DTSTART:20280212T010000Z", "DURATION:PT90M", "SUMMARY:OK duration"),
      event("4", "DTSTART:20280213T100000", "DTEND:20280213T120000", "SUMMARY:OK wall time"),
      event("5", "DTSTART;VALUE=DATE:20280214", "DTEND;VALUE=DATE:20280215", "SUMMARY:OK all day"),
      event("6", "DTSTART:20280215T010000Z", "STATUS:CANCELLED", "SUMMARY:OK cancelled"),
      event("7", "DTSTART:20280216T010000Z", "SUMMARY:OK invited", "ORGANIZER;CN=Ben Host:mailto:ben.ok@example.com", `ATTENDEE;CN=Studio:mailto:${OWNER}`),
      event("8", "DTSTART:20280217T010000Z", "SUMMARY:OK known client", `ATTENDEE;CN=Other Spelling:mailto:${String(known.email).toUpperCase()}`),
      event("9", "DTSTART;TZID=Singapore Standard Time:20280218T090000", "SUMMARY:OK windows zone"),
      event("10", "DTSTART;TZID=Nowhere/Special:20280219T090000", "SUMMARY:OK unknown zone"),
      event("11", "DTSTART:20280220T010000Z", "SUMMARY:OK حفل زفاف งานแต่ง"),
      event("12", `DTSTART:${day(7)}T010000Z`, `DTEND:${day(7)}T020000Z`, "RRULE:FREQ=WEEKLY;COUNT=4", `EXDATE:${day(14)}T010000Z`, "SUMMARY:OK repeat"),
      event("12", `RECURRENCE-ID:${day(21)}T010000Z`, `DTSTART:${day(22)}T030000Z`, `DTEND:${day(22)}T040000Z`, "SUMMARY:OK repeat moved"),
      "BEGIN:VTODO\r\nUID:t\r\nSUMMARY:OK a task\r\nEND:VTODO",
    );
    await openImport(page);
    await choose(page, ics(file));
    await expect(page.getByText("14 row(s) found")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText("1 with notes")).toBeVisible();
    await shot(page, "success-review");
    await importButton(page, 14).click();
    await expect(page.getByText(/^14 .* and 14 shifts imported successfully/)).toBeVisible({ timeout: 90_000 });
    await expect(sheet(page)).toBeHidden();

    const saved = await bookings(/^OK /);
    const byTitle = Object.fromEntries(saved.map((b) => [b.title, [
      b.sessions[0].startAt.toISOString().slice(0, 16), b.sessions[0].endAt.toISOString().slice(0, 16), b.clientName, b.status,
    ]]));
    const iso = (d: string, time: string) => `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}T${time}`;
    expect(saved).toHaveLength(14);
    expect(byTitle).toMatchObject({
      "OK Reyes wedding": ["2028-02-10T06:00", "2028-02-10T12:00", "Ana Cruz", "booked"],
      "OK file zone": ["2028-02-11T00:00", "2028-02-11T02:00", "OK file zone", "booked"],
      "OK duration": ["2028-02-12T01:00", "2028-02-12T02:30", "OK duration", "booked"],
      "OK wall time": ["2028-02-13T02:00", "2028-02-13T04:00", "OK wall time", "booked"],
      "OK all day": ["2028-02-13T16:00", "2028-02-13T16:00", "OK all day", "booked"],
      "OK cancelled": ["2028-02-15T01:00", "2028-02-15T01:00", "OK cancelled", "cancelled"],
      "OK invited": ["2028-02-16T01:00", "2028-02-16T01:00", "Ben Host", "booked"],
      "OK known client": ["2028-02-17T01:00", "2028-02-17T01:00", known.name, "booked"],
      "OK windows zone": ["2028-02-18T01:00", "2028-02-18T01:00", "OK windows zone", "booked"],
      "OK unknown zone": ["2028-02-19T01:00", "2028-02-19T01:00", "OK unknown zone", "booked"],
      "OK حفل زفاف งานแต่ง": ["2028-02-20T01:00", "2028-02-20T01:00", "OK حفل زفاف งานแต่ง", "booked"],
      "OK repeat moved": [iso(day(22), "03:00"), iso(day(22), "04:00"), "OK repeat", "booked"],
    });
    const repeats = saved.filter((b) => /^OK repeat/.test(b.title));
    expect(repeats.map((b) => b.sessions[0].startAt.toISOString().slice(0, 16))).toEqual(
      [iso(day(7), "01:00"), iso(day(22), "03:00"), iso(day(28), "01:00")]);
    expect(new Set(repeats.map((b) => String(b.clientId))).size).toBe(1);
    const wedding = saved.find((b) => b.title === "OK Reyes wedding")!;
    expect(wedding.location.address).toBe("Taal Vista, Tagaytay");
    expect(wedding.notes).toBe("Bring the long lens; two cameras\nSecond line 📷");
    expect(String(saved.find((b) => b.title === "OK known client")!.clientId)).toBe(String(known._id));
    expect((await clients(/^Ana Cruz$/))[0].email).toBe("ana.ok@example.com");
    // 14 bookings, less one known client and two shared ones in the repeat.
    expect(await db.collection("clients").countDocuments({ workspaceId: ws })).toBe(clientsBefore + 11);
    const ids = saved.map((b) => b._id);
    expect(await db.collection("activitylogs").countDocuments({ entityId: { $in: ids }, action: "created" })).toBe(14);
    // The finished job keeps no client details, and the owner gets one notification.
    const job = (await latestJob())!;
    expect(job.status).toBe("completed");
    expect(job.rows).toBeUndefined();
    await expect.poll(() => db.collection("notifications").countDocuments({ entityId: job._id, type: "booking.import_completed" })).toBeGreaterThan(0);
    // Nothing needs a reload to show up.
    await page.goto(`/bookings?view=table&q=${encodeURIComponent("OK Reyes")}`);
    await expect(page.getByRole("cell", { name: "OK Reyes wedding" })).toBeVisible({ timeout: 60_000 });
    await shot(page, "success-list");
  });

  test("repeat of the same file: asks first, cancel writes nothing, continue writes again", async ({ page }) => {
    const file = ics(calendar(event("d", "DTSTART:20280301T010000Z", "SUMMARY:DUP shoot", "ATTENDEE;CN=Dup Client:mailto:dup@example.com")), "AGAIN.ICS");
    for (const [round, expected] of [[1, 1], [2, 2]] as const) {
      await openImport(page);
      await choose(page, file);
      await importButton(page, 1).click({ timeout: 30_000 });
      if (round === 2) {
        const ask = page.getByRole("dialog", { name: "Already imported?" });
        await expect(ask).toContainText("DUP shoot", { timeout: 30_000 });
        await shot(page, "duplicate");
        await ask.getByRole("button", { name: "Cancel" }).click();
        await expect(importButton(page, 1)).toBeEnabled();
        expect(await bookings(/^DUP/)).toHaveLength(1);
        await importButton(page, 1).click();
        await ask.getByRole("button", { name: "Import anyway" }).click();
      }
      await expect(page.getByText(/^1 .* imported successfully/)).toBeVisible({ timeout: 60_000 });
      await expect.poll(async () => (await bookings(/^DUP/)).length).toBe(expected);
    }
    expect(await clients(/^Dup Client$/)).toHaveLength(1);
  });

  test("partial before saving: bad events are explained and left out, good ones are saved", async ({ page }) => {
    await openImport(page);
    await choose(page, ics("\uFEFF" + calendar(
      event("p1", "DTSTART:20280401T010000Z", "SUMMARY:PART good"),
      event("p2", "DTSTART;TZID=Asia/Manila:20280402T200000", "DTEND;TZID=Asia/Manila:20280403T020000", "SUMMARY:PART overnight"),
      event("p3", "DTSTART;VALUE=DATE:20280404", "DTEND;VALUE=DATE:20280407", "SUMMARY:PART three days"),
      event("p9", "DTSTART;TZID=Asia/Manila:20280405T180000", "DTEND;TZID=Asia/Manila:20280406T000000", "SUMMARY:PART until midnight"),
      event("p4", "DTSTART:20280408T050000Z", "DTEND:20280408T010000Z", "SUMMARY:PART backwards"),
      event("p5", "DTSTART:20280409T010000Z"),
      event("p6", "DTSTART:notadate", "SUMMARY:PART unreadable"),
      event("p7", "DTSTART:20280410T010000Z", `SUMMARY:PART long ${"x".repeat(300)}`, `DESCRIPTION:${"n".repeat(5000)}`),
      event("p8", "DTSTART:20280411T010000Z", "SUMMARY:PART odd guest", "ATTENDEE;CN=Exchange Person:invalid:nomail"),
    )));
    await expect(page.getByText("8 row(s) found")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText("1 event couldn't be read and was left out.")).toBeVisible();
    await shot(page, "partial-review");
    await page.getByText(/^3 skipped/).click();
    const errors = page.getByRole("dialog", { name: "Import errors" });
    await expect(errors).toContainText("PART three days");
    await expect(errors).toContainText("must be shorter than 24 hours");
    await expect(errors).toContainText("End must be on or after start");
    await expect(errors).toContainText("Nothing has been imported yet");
    await shot(page, "partial-errors");
    await page.keyboard.press("Escape");
    await page.getByText(/^4 with notes/).click();
    const notes = page.getByRole("dialog", { name: "Import notes" });
    await expect(notes).toContainText("PART overnight");
    await expect(notes).toContainText("saved as two shifts");
    await expect(notes).toContainText("saved as ending at 11:59");
    await shot(page, "partial-notes");
    await page.keyboard.press("Escape");
    await importButton(page, 5).click();
    await expect(page.getByText(/^5 .* and 6 shifts imported successfully/)).toBeVisible({ timeout: 60_000 });
    const saved = await bookings(/^PART/);
    expect(saved.map((b) => b.title.slice(0, 14))).toEqual(["PART good", "PART overnight", "PART until mid", "PART long xxxx", "PART odd guest"]);
    const times = (i: number) => saved[i].sessions.map((s: { startAt: Date; endAt: Date }) => [s.startAt.toISOString().slice(0, 16), s.endAt.toISOString().slice(0, 16)]);
    expect(times(1)).toEqual([["2028-04-02T12:00", "2028-04-02T15:59"], ["2028-04-02T16:00", "2028-04-02T18:00"]]);
    expect(times(2)).toEqual([["2028-04-05T10:00", "2028-04-05T15:59"]]);
    expect(saved[3].title.length).toBeLessThanOrEqual(160);
    expect(saved[3].notes.length).toBeLessThanOrEqual(2000);
    expect((await clients(/^Exchange Person$/))[0].email ?? null).toBeNull();
  });

  test("partial while saving: one failed write is reported and leaves nothing behind", async ({ page }) => {
    await setRule("bookings", { title: { $ne: "HALF broken" } });
    try {
      await openImport(page);
      await choose(page, ics(calendar(
        event("h1", "DTSTART:20280501T010000Z", "SUMMARY:HALF one"),
        event("h2", "DTSTART:20280502T010000Z", "SUMMARY:HALF broken"),
        event("h3", "DTSTART:20280503T010000Z", "SUMMARY:HALF three"),
      )));
      await importButton(page, 3).click({ timeout: 30_000 });
      const errors = page.getByRole("dialog", { name: "Import errors" });
      await expect(errors).toContainText("HALF broken", { timeout: 60_000 });
      await expect(errors).toContainText("Imported 2 · Updated 0 · Skipped 1");
      await shot(page, "partial-saved");
      await expect(errors.locator("p.text-destructive")).toHaveText(/^We couldn't save this .*\. Please try again\.$/);
      await expect(errors).not.toContainText("Fix the rows above");
      await page.keyboard.press("Escape");
      await expect(sheet(page).getByRole("button", { name: "View 1 error(s)" })).toBeVisible();
    } finally {
      await setRule("bookings", {});
    }
    expect((await bookings(/^HALF/)).map((b) => b.title)).toEqual(["HALF one", "HALF three"]);
    expect(await clients(/^HALF broken$/)).toHaveLength(0);
    const job = (await latestJob())!;
    await expect.poll(() => db.collection("notifications").countDocuments({ entityId: job._id, type: "booking.import_partial" })).toBeGreaterThan(0);
  });

  test("nothing could be saved: says so, and a retry works once the cause is gone", async ({ page }) => {
    const file = ics(calendar(event("n1", "DTSTART:20280601T010000Z", "SUMMARY:NONE one"), event("n2", "DTSTART:20280602T010000Z", "SUMMARY:NONE two")));
    await setRule("bookings", { title: { $not: /^NONE/ } });
    await openImport(page);
    await choose(page, file);
    await importButton(page, 2).click({ timeout: 30_000 });
    await expect(page.getByText("Import failed — see details")).toBeVisible({ timeout: 60_000 });
    await expect(page.getByRole("dialog", { name: "Import errors" })).toContainText("Imported 0 · Updated 0 · Skipped 2");
    await shot(page, "all-failed");
    expect(await clients(/^NONE/)).toHaveLength(0);
    await setRule("bookings", {});
    await page.keyboard.press("Escape");
    await sheet(page).getByRole("button", { name: "Close" }).click();
    await openImport(page);
    await choose(page, file);
    await importButton(page, 2).click({ timeout: 30_000 });
    await expect(page.getByText(/^2 .* imported successfully/)).toBeVisible({ timeout: 60_000 });
    expect(await bookings(/^NONE/)).toHaveLength(2);
  });

  test("files that can't be used are refused, and a good file works right after", async ({ page }) => {
    await restartServer(page);
    await openImport(page);
    const unreadable = "Could not read this file. Make sure it's a valid CSV, XLSX, or ICS file.";
    const none = "We found no events to import in this calendar file.";
    const cases: [string, ReturnType<typeof ics>, string][] = [
      ["empty", ics(""), unreadable],
      ["web page", ics("<html><body>Sign in</body></html>"), unreadable],
      ["cut off halfway", ics(many("CUT", 3).slice(0, 180)), unreadable],
      ["a picture", { ...ics(""), buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, 255, 254]) }, unreadable],
      ["another calendar format", ics("BEGIN:VCARD\r\nVERSION:3.0\r\nFN:X\r\nEND:VCARD\r\n"), unreadable],
      ["no events", ics(calendar()), none],
      ["tasks only", ics(calendar("BEGIN:VTODO\r\nUID:1\r\nSUMMARY:x\r\nEND:VTODO")), none],
      ["repeat that ended long ago", ics(calendar(event("o", "DTSTART:20150101T010000Z", "RRULE:FREQ=WEEKLY;COUNT=5", "SUMMARY:Old"))), none],
      ["every event broken", ics(calendar(event("b", "DTSTART:never", "SUMMARY:x"))), unreadable],
      ["over 2 MB", ics(calendar(event("big", "DTSTART:20280101T010000Z", `DESCRIPTION:${"x".repeat(2_100_000)}`))), "This file is larger than the 2 MB limit."],
      ["wrong type", { name: "photo.png", mimeType: "image/png", buffer: Buffer.from("x") }, unreadable],
    ];
    const jobs = await db.collection("bookingimportjobs").countDocuments();
    for (const [label, file, message] of cases) {
      await choose(page, ics(calendar(event("g", "DTSTART:20280701T010000Z", "SUMMARY:Good"))));
      await expect(importButton(page, 1), label).toBeVisible({ timeout: 30_000 });
      await page.getByRole("button", { name: /^Step 1 of 3: Upload$/ }).click();
      await choose(page, file);
      await expect.soft(page.getByText(message), label).toBeVisible({ timeout: 15_000 });
      await expect.soft(importButton(page, 1), label).toBeHidden();
    }
    await shot(page, "refused");
    expect(await db.collection("bookingimportjobs").countDocuments()).toBe(jobs);
  });

  test("connection trouble: nothing started, or started without us hearing back", async ({ page }) => {
    await openImport(page);
    await choose(page, ics(calendar(event("c1", "DTSTART:20280801T010000Z", "SUMMARY:NET shoot"))));
    await page.route("**/api/bookings/import*", (route) => route.abort());
    await importButton(page, 1).click({ timeout: 30_000 });
    await expect(page.getByText(/Couldn't confirm whether the import started/)).toBeVisible({ timeout: 15_000 });
    await shot(page, "offline");
    expect(await bookings(/^NET/)).toHaveLength(0);
    await page.unroute("**/api/bookings/import*");

    // The server gets the request, the browser never gets the answer.
    await page.route("**/api/bookings/import", async (route) => {
      if (route.request().method() === "POST") await route.fetch();
      await route.abort();
    });
    await importButton(page, 1).click();
    await expect(page.getByText(/^1 .* imported successfully/)).toBeVisible({ timeout: 60_000 });
    expect(await bookings(/^NET/)).toHaveLength(1);
  });

  test("leaving, returning and a second tab: one import, no double writes", async ({ page, context }) => {
    await openImport(page);
    await choose(page, ics(many("TAB", 300)));
    await expect(importButton(page, 300)).toBeVisible({ timeout: 30_000 });
    const other = await context.newPage();
    await openImport(other);
    await choose(other, ics(calendar(event("o1", "DTSTART:20280901T010000Z", "SUMMARY:OTHER shoot"))));
    await expect(importButton(other, 1)).toBeVisible({ timeout: 30_000 });

    await importButton(page, 300).dblclick();
    await expect(page.getByRole("progressbar")).toBeVisible({ timeout: 60_000 });
    await shot(page, "running");
    await importButton(other, 1).click();
    await expect(other.getByText(/Another import is already running/)).toBeVisible({ timeout: 30_000 });
    await page.reload();
    await expect.poll(async () => (await latestJob())!.status, { timeout: 180_000 }).toBe("completed");
    expect(await bookings(/^TAB/)).toHaveLength(300);
    expect(await bookings(/^OTHER/)).toHaveLength(0);
    expect(await db.collection("bookingimportjobs").countDocuments({ totalGroups: 300 })).toBe(1);
    await other.close();
  });

  test("crash halfway: the import picks up again and nothing is saved twice", async ({ page }) => {
    const series = event("s", `DTSTART:${day(2)}T030000Z`, "RRULE:FREQ=DAILY;COUNT=60", "SUMMARY:CRASH series");
    const singles = Array.from({ length: 340 }, (_, i) => event(`k${i}`, `DTSTART:${day(3 + i)}T050000Z`, `SUMMARY:CRASH ${i}`));
    await openImport(page);
    await choose(page, ics(calendar(series, ...singles)));
    await importButton(page, 400).click({ timeout: 30_000 });
    const loads: string[] = [];
    const messages: string[] = [];
    page.on("load", () => loads.push("reloaded"));
    await page.exposeFunction("sawMessage", (text: string) => messages.push(text));
    await page.evaluate(() => new MutationObserver(() => {
      for (const el of document.querySelectorAll("[data-sonner-toast]")) void (window as never as { sawMessage(t: string): void }).sawMessage(el.textContent ?? "");
    }).observe(document.body, { childList: true, subtree: true }));
    await expect.poll(async () => (await bookings(/^CRASH/)).length, { timeout: 90_000, intervals: [50] }).toBeGreaterThan(20);
    await fetch(`${CONTROL}/restart`, { method: "POST" });
    const atCrash = (await bookings(/^CRASH/)).length;
    console.log("saved when the server died:", atCrash);
    expect(atCrash).toBeLessThan(400);
    // Don't wait three minutes for the dead worker's claim to run out.
    await db.collection("bookingimportjobs").updateOne({ workspaceId: ws, active: true }, { $set: { leaseUntil: new Date(0) } });
    await expect.poll(async () => (await latestJob())!.status, { timeout: 240_000 }).toBe("completed");
    const saved = await bookings(/^CRASH/);
    expect(saved).toHaveLength(400);
    expect(new Set(saved.map((b) => `${b.title}|${b.firstSessionStart.toISOString()}`)).size).toBe(400);
    expect(await clients(/^CRASH series$/)).toHaveLength(1);
    expect((await latestJob())!.result).toMatchObject({ created: 400, errors: [] });
    // The open page finds out by itself. (A restarted dev server may reload it, which also closes the sheet.)
    await expect(sheet(page)).toBeHidden({ timeout: 180_000 });
    await expect(page.getByRole("cell", { name: /^CRASH/ }).first()).toBeVisible({ timeout: 180_000 });
    console.log("after the crash the page", loads.length ? "was reloaded by the dev server" : "stayed open", "| messages:", [...new Set(messages)].join(" / "));
    expect(loads.length > 0 || messages.some((m) => /^400 .* imported successfully/.test(m))).toBe(true);
  });

  test("a job that keeps failing stops, says so, and can be tried again", async ({ page }) => {
    await restartServer(page);
    await openImport(page);
    await choose(page, ics(calendar(event("f1", "DTSTART:20281001T010000Z", "SUMMARY:STUCK shoot"))));
    await setRule("bookingimportjobitems", { status: { $ne: "done" } });
    await importButton(page, 1).click({ timeout: 30_000 });
    // Three tries, 30 and 60 seconds apart: skip the waits, not the tries.
    await expect(async () => {
      await db.collection("bookingimportjobs").updateOne({ workspaceId: ws, active: true }, { $set: { nextAttemptAt: null } });
      await expect(page.getByRole("alert").getByText("Import failed. Please try again.")).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 60_000 });
    await shot(page, "job-failed");
    await setRule("bookingimportjobitems", {});
    const job = (await latestJob())!;
    expect([job.status, job.active, job.attempts]).toEqual(["failed", false, 3]);
    expect(await bookings(/^STUCK/)).toHaveLength(0);
    expect(await clients(/^STUCK/)).toHaveLength(0);
    await expect.poll(() => db.collection("notifications").countDocuments({ entityId: job._id, type: "booking.import_failed" })).toBeGreaterThan(0);
    await importButton(page, 1).click();
    await expect(page.getByText(/^1 .* imported successfully/).first()).toBeVisible({ timeout: 60_000 });
    expect(await bookings(/^STUCK/)).toHaveLength(1);
  });

  test("more than one import can take: choose dates, then import the full 500", async ({ page }) => {
    await openImport(page);
    await choose(page, ics(many("MANY", 620)));
    await expect(page.getByText("500 events in these dates")).toBeVisible({ timeout: 30_000 });
    const apply = page.getByRole("button", { name: "Use these dates" });
    const to = page.getByLabel("To", { exact: true });
    const suggested = await to.inputValue();
    await to.fill("2031-01-01");
    await expect(page.getByText(/^620 events in these dates. Choose a shorter range/)).toBeVisible();
    await expect(apply).toBeDisabled();
    await to.fill("2001-01-01");
    await expect(page.getByText("No events in these dates")).toBeVisible();
    await expect(apply).toBeDisabled();
    await to.fill(suggested);
    await apply.click();
    await expect(page.getByText("500 row(s) found")).toBeVisible({ timeout: 30_000 });
    const started = Date.now();
    await importButton(page, 500).click();
    await expect(page.getByText(/^500 .* imported successfully/).first()).toBeVisible({ timeout: 240_000 });
    console.log("500 events took", Math.round((Date.now() - started) / 1000), "s");
    expect(await bookings(/^MANY/)).toHaveLength(500);
  });

  test("the same screen still takes a spreadsheet", async ({ page }) => {
    await openImport(page);
    const csv = "title,client_name,client_email,start_at\r\nCSV shoot,Csv Client,csv@example.com,2028-11-01T01:00:00Z\r\n";
    await choose(page, { name: "a.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
    await importButton(page, 1).click({ timeout: 30_000 });
    await expect(page.getByText(/^1 .* imported successfully/)).toBeVisible({ timeout: 60_000 });
    expect((await bookings(/^CSV/))[0].clientName).toBe("Csv Client");
  });

  test("not allowed: too many imports in a row, or no longer the owner", async ({ page }) => {
    await openImport(page);
    await choose(page, ics(calendar(event("r1", "DTSTART:20281201T010000Z", "SUMMARY:LIMIT shoot"))));
    await expect(importButton(page, 1)).toBeVisible({ timeout: 30_000 });

    // Hand the workspace to someone else: both the record and the membership make an owner.
    const ownerId = (await db.collection("workspaces").findOne({ _id: ws }))!.ownerUserId;
    const role = async (value: string, holder: string) => {
      await db.collection("workspaces").updateOne({ _id: ws }, { $set: { ownerUserId: holder } });
      return db.collection("users").updateOne(
        { workosUserId: ownerId, "memberships.workspaceId": ws }, { $set: { "memberships.$.role": value } });
    };
    expect((await role("staff", "user_someone_else")).matchedCount).toBe(1);
    try {
      const refused = page.waitForResponse((r) => r.url().endsWith("/api/bookings/import") && r.request().method() === "POST");
      await importButton(page, 1).click();
      expect((await refused).status()).toBe(403);
      await expect(page.locator("[data-sonner-toast]").first()).toBeVisible();
      console.log("not the owner:", await page.locator("[data-sonner-toast]").first().innerText());
      await shot(page, "forbidden");
    } finally {
      await role("owner", ownerId);
    }
    for (let i = 0; i < 10; i++) await page.request.post("/api/bookings/import", { data: { rows: [] } });
    await importButton(page, 1).click();
    await expect(page.locator("[data-sonner-toast]").filter({ hasText: /\d+ second|minute|too many/i }).first()).toBeVisible({ timeout: 15_000 });
    await shot(page, "rate-limited");
    expect(await bookings(/^LIMIT/)).toHaveLength(0);
  });
});

test.describe("the other changes, saved and failing for real", () => {
  test("client finder: no match and a failed search", async ({ page }) => {
    await page.goto("/bookings?view=table");
    const finder = page.locator("button:has(svg.lucide-user-search)");
    await expect(async () => {
      await finder.click({ timeout: 5_000 });
      await expect(page.getByRole("option").first()).toBeVisible({ timeout: 5_000 });
    }).toPass({ timeout: 120_000 });
    const search = page.locator('[data-slot="popover-content"] input');
    await search.fill("zzzz-nobody");
    await expect(page.locator('[data-slot="popover-content"] [role="status"]')).toBeVisible();
    await expect(page.getByRole("option")).toHaveCount(0);
    await page.route("**/api/clients?*", (route) => route.abort());
    await search.fill("a");
    await expect(page.locator('[data-slot="popover-content"] [role="alert"]')).toBeVisible();
    await page.unroute("**/api/clients?*");
    await search.fill("");
    await expect(page.getByRole("option").first()).toBeVisible();
  });

  test("vocabulary: Save changes the menu and survives a reload; a failed save doesn't", async ({ page }) => {
    await page.goto("/settings/customize");
    const section = page.getByTestId("vocabulary-section");
    await expect(section).toBeVisible({ timeout: 120_000 });
    const menu = page.locator('[data-sidebar="content"]').first();
    const before = await menu.innerText();
    const pick = async (n: number) => { await section.getByRole("radio").nth(n).click(); await page.mouse.move(0, 0); };
    const save = section.locator("button:not([role=radio])").last();
    const stored = async () => (await db.collection("workspaces").findOne({ _id: ws }))!.vocabularyPreset ?? null;
    const was = await stored();

    await page.route("**/settings/customize", (route) => (route.request().method() === "POST" ? route.fulfill({ status: 500, body: "" }) : route.continue()));
    await pick(3);
    await save.click();
    await expect(page.locator("[data-sonner-toast]")).toBeVisible({ timeout: 15_000 });
    await shot(page, "vocabulary-failed");
    await expect(section.getByRole("radio").nth(3)).toBeChecked();
    expect(await stored()).toBe(was);
    await page.unroute("**/settings/customize");

    await page.goto("/settings/customize");
    await expect(section).toBeVisible({ timeout: 60_000 });
    await pick(3);
    expect(await menu.innerText()).toBe(before);
    await save.click();
    await expect.poll(() => menu.innerText(), { timeout: 30_000 }).not.toBe(before);
    const after = await menu.innerText();
    await page.reload();
    await expect.poll(() => menu.innerText(), { timeout: 30_000 }).toBe(after);
    await db.collection("workspaces").updateOne({ _id: ws }, { $set: { vocabularyPreset: was } });
  });
});
