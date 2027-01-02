import { test, expect, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * One batched run. Public: the Discover country filter at 375/768/1280 x 5
 * locales x light/dark. In-app (1280, read-only): import steps + footer + .ics,
 * client finder, vocabulary preview, publish hint. Nothing is saved: the import
 * response is mocked and the vocabulary choice is discarded.
 */

const LOCALES = ["en", "fil", "id", "ar", "th"] as const;
const WIDTHS = [375, 768, 1280] as const;
const SHOTS = path.join(process.cwd(), ".driver-shots", "import-discover");
const country = (l: string) =>
  JSON.parse(readFileSync(path.join(process.cwd(), "messages", `${l}.json`), "utf8")).marketing.discover.country as Record<string, string>;
const countryName = (l: string, code: string) => new Intl.DisplayNames([l], { type: "region" }).of(code)!;

async function noHorizontalOverflow(page: Page, tag: string) {
  const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(over, `horizontal overflow ${tag}`).toBeLessThanOrEqual(1);
}

/** WCAG contrast of an element's text against its nearest painted background. */
const contrast = (page: Page, selector: string) =>
  page.locator(selector).first().evaluate((el) => {
    const px = (css: string) => {
      const c = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
      c.fillStyle = css;
      c.fillRect(0, 0, 1, 1);
      return [...c.getImageData(0, 0, 1, 1).data];
    };
    const lum = (c: number[]) => {
      const [r, g, b] = c.slice(0, 3).map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    let node: Element | null = el;
    while (node && px(getComputedStyle(node).backgroundColor)[3] < 255) node = node.parentElement;
    const [a, b] = [lum(px(getComputedStyle(el).color)), lum(px(getComputedStyle(node ?? document.body).backgroundColor))].sort((x, y) => y - x);
    return (a + 0.05) / (b + 0.05);
  });

test.describe("public: Discover country filter", () => {
  test.use({ storageState: { cookies: [], origins: [] } });
  test.setTimeout(6 * 60_000);

  for (const theme of ["light", "dark"] as const) {
    test(`searchable multi-select, ${theme}`, async ({ browser }) => {
      const ctx = await browser.newContext();
      await ctx.addInitScript((t) => localStorage.setItem("theme", t), theme);
      const page = await ctx.newPage();
      const tiles = page.locator('main a[href^="?p="]');

      for (const locale of LOCALES) {
        const c = country(locale);
        await page.goto(`${locale === "en" ? "" : `/${locale}`}/discover`, { waitUntil: "domcontentloaded" });
        const trigger = page.getByRole("button", { name: new RegExp(`^${c.label}`) });
        await expect(trigger).toContainText(c.all, { timeout: 30_000 });

        for (const width of WIDTHS) {
          const tag = `${locale}-${width}-${theme}`;
          await page.setViewportSize({ width, height: 900 });
          await noHorizontalOverflow(page, tag);
          const list = page.getByRole("listbox", { name: c.label });
          await expect(async () => {
            if (!(await list.isVisible())) await trigger.click();
            await expect(list).toBeVisible({ timeout: 3_000 });
          }).toPass();
          await expect(list.getByRole("option").first().locator("svg").first()).toBeVisible();
          const box = (await list.boundingBox())!;
          expect(box.x >= 0 && box.x + box.width <= width, `list inside viewport ${tag}`).toBe(true);
          expect(await contrast(page, '[role="option"] span'), `contrast ${tag}`).toBeGreaterThan(4.5);

          if (width === 1280) {
            // Search by English name works in every locale; two picks combine.
            const search = page.getByRole("combobox", { name: c.search });
            await search.fill("singapore");
            await list.getByRole("option", { name: countryName(locale, "SG") }).click();
            await expect(page).toHaveURL(/country=SG/);
            await expect(tiles).toHaveCount(0, { timeout: 15_000 });
            await search.fill("PH");
            await list.getByRole("option", { name: countryName(locale, "PH"), exact: true }).click();
            await expect(page).toHaveURL(/country=SG%2CPH/);
            await expect(tiles.first()).toBeVisible({ timeout: 15_000 });
            await search.fill("");
          }
          if (locale === "en" || locale === "ar") await page.screenshot({ path: path.join(SHOTS, `country-${tag}.png`) });
          await page.keyboard.press("Escape");
          await expect(list).toBeHidden();
        }
      }
      await ctx.close();
    });
  }
});

test("public: the header's Discover link clears the filters with the results", async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: { cookies: [], origins: [] }, viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  const c = country("en");
  await page.goto("/discover?country=PH");
  const trigger = page.getByRole("button", { name: new RegExp(`^${c.label}`) });
  await expect(trigger).toContainText("Philippines", { timeout: 60_000 });
  await expect(async () => {
    await page.locator("header").getByRole("link", { name: "Discover" }).first().click();
    await expect(page).toHaveURL(/\/discover$/, { timeout: 5_000 });
  }).toPass();
  await expect(trigger).toContainText(c.all, { timeout: 15_000 });
  await page.locator("main").getByRole("group").getByRole("button").nth(1).click();
  await expect(page).toHaveURL(/category=/);
  expect(page.url()).not.toContain("country=");
  await ctx.close();
});

test.describe("in-app (1280, read-only)", () => {
  test.use({ viewport: { width: 1280, height: 900 } });
  test.setTimeout(5 * 60_000);

  test("sessions: client finder, .ics import, steps and footer", async ({ page }) => {
    await page.goto("/bookings?view=table");
    const finder = page.locator("button:has(svg.lucide-user-search)");
    await expect(finder).toBeVisible({ timeout: 90_000 });
    await expect(async () => {
      await finder.click();
      await expect(page.getByRole("option").first()).toBeVisible({ timeout: 5_000 });
    }).toPass();
    const name = (await page.getByRole("option").first().innerText()).trim();
    await page.screenshot({ path: path.join(SHOTS, "client-finder.png") });
    await page.getByRole("option").first().click();
    await expect(page).toHaveURL(/client=[a-f0-9]{24}/, { timeout: 30_000 });
    await expect(finder).toContainText(name, { timeout: 30_000 });
    await page.screenshot({ path: path.join(SHOTS, "client-filtered.png") });

    await page.route("**/api/bookings/import", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      await route.fulfill({
        json: { created: 0, updated: 0, skipped: 0, shifts: 0, errors: [{ index: 0, row: {}, kind: "validation", message: "Mocked failure" }] },
      });
    });
    await page.getByRole("button", { name: /^Import/ }).click();
    // Relative: repeating events are only read three months ahead.
    const day = (ahead: number) => new Date(Date.now() + ahead * 86_400_000).toISOString().slice(0, 10).replaceAll("-", "");
    const ics = [
      "BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:1", `DTSTART:${day(14)}T010000Z`, `DTEND:${day(14)}T030000Z`,
      "RRULE:FREQ=WEEKLY;COUNT=3", "SUMMARY:Garden wedding", "ATTENDEE;CN=Ana Cruz:mailto:ana@example.com", "END:VEVENT", "END:VCALENDAR",
    ].join("\r\n");
    await expect(page.getByTestId("import-upload-step")).toBeVisible({ timeout: 30_000 });
    await page.screenshot({ path: path.join(SHOTS, "import-upload.png") });

    // Too many events for one import: choose dates first.
    const many = Array.from({ length: 501 }, (_, i) => `BEGIN:VEVENT\r\nUID:m${i}\r\nDTSTART:${day(i + 1)}T010000Z\r\nSUMMARY:Shoot\r\nEND:VEVENT`);
    await page.locator('input[type="file"]').setInputFiles({
      name: "year.ics", mimeType: "text/calendar", buffer: Buffer.from(["BEGIN:VCALENDAR", "VERSION:2.0", ...many, "END:VCALENDAR"].join("\r\n")),
    });
    await expect(page.getByText("500 events in these dates")).toBeVisible({ timeout: 30_000 });
    await noHorizontalOverflow(page, "date range");
    await page.screenshot({ path: path.join(SHOTS, "import-range.png") });
    await page.locator('input[type="file"]').setInputFiles({ name: "shoots.ics", mimeType: "text/calendar", buffer: Buffer.from(ics) });
    await expect(page.getByText("3 row(s) found")).toBeVisible({ timeout: 30_000 });

    const step = (s: string) => page.getByRole("button", { name: new RegExp(`^Step \\d of 3: ${s}$`) });
    await step("Match columns").click();
    await expect(step("Match columns")).toHaveAttribute("aria-current", "step");
    const footer = page.getByTestId("import-footer");
    const [back, next] = [(await footer.getByRole("button", { name: "Back" }).boundingBox())!, (await footer.getByRole("button", { name: "Continue" }).boundingBox())!];
    expect(Math.abs(back.y - next.y)).toBeLessThan(2);
    expect(next.x - (back.x + back.width)).toBeLessThan(16);
    await page.screenshot({ path: path.join(SHOTS, "import-map.png") });

    await step("Review").click();
    await footer.getByRole("button", { name: /^Import 3/ }).click();
    const message = footer.getByText(/^0 .* imported successfully/);
    await expect(message).toBeVisible({ timeout: 15_000 });
    await page.keyboard.press("Escape");
    const close = (await footer.getByRole("button", { name: "Close" }).boundingBox())!;
    const [text, frame] = [(await message.boundingBox())!, (await footer.boundingBox())!];
    expect(text.y).toBeGreaterThan(close.y + close.height - 1);
    expect(frame.x + frame.width - (text.x + text.width)).toBeLessThan(24);
    await page.screenshot({ path: path.join(SHOTS, "import-done.png") });
  });

  test("settings: the menu preview sits at the start and the real menu waits for Save", async ({ page }) => {
    for (const locale of ["en", "ar"] as const) {
      await page.goto(`${locale === "en" ? "" : "/ar"}/settings/customize`);
      const preview = page.getByTestId("vocabulary-preview");
      await expect(preview).toBeVisible({ timeout: 90_000 });
      const [p, r] = [(await preview.boundingBox())!, (await page.getByRole("radiogroup").first().boundingBox())!];
      if (locale === "en") expect(p.x + p.width).toBeLessThan(r.x);
      else expect(r.x + r.width).toBeLessThan(p.x);
      expect(p.width).toBeLessThan(260);

      const menu = page.locator('[data-sidebar="content"]').first();
      const before = await menu.innerText();
      const previewBefore = await preview.innerText();
      const unchecked = page.getByRole("radiogroup").first().locator('[role="radio"][aria-checked="false"]').nth(2); // not the preset "Match business type" already shows
      await unchecked.click();
      await expect.poll(() => preview.innerText()).not.toBe(previewBefore);
      expect(await menu.innerText()).toBe(before);
      await page.screenshot({ path: path.join(SHOTS, `vocabulary-${locale}.png`) });
      await page.locator("section[data-testid=vocabulary-section] button:not([role=radio])").first().click();
      await page.mouse.move(0, 0);
      await expect.poll(() => preview.innerText()).toBe(previewBefore);
    }
  });

  test("publish dialog: the info button explains Discover on hover", async ({ page }) => {
    await page.goto("/portfolio");
    const resume = page.getByRole("button", { name: /Continue where you left off/ });
    await resume.waitFor({ timeout: 60_000 }).then(() => resume.click()).catch(() => {});
    const publish = page.getByRole("button", { name: /^Publish/ }).first();
    await expect(publish).toBeVisible({ timeout: 90_000 });
    await publish.click();
    const discard = page.getByRole("button", { name: "Discard" });
    await discard.waitFor({ timeout: 5_000 }).then(() => discard.click()).catch(() => {});
    await page.getByRole("button", { name: /public directory of portfolios/ }).hover();
    await expect(page.locator('[data-slot="tooltip-content"]')).toContainText("public directory of portfolios", { timeout: 10_000 });
    await page.screenshot({ path: path.join(SHOTS, "publish-hint.png") });
  });
});
