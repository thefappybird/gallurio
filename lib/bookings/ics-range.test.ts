import { describe, expect, it } from "vitest";
import { rowDay, suggestRange } from "./ics-range";

describe("rowDay", () => {
  it("reads instants in the workspace zone and leaves plain dates alone", () => {
    expect(rowDay("2026-06-15T20:00:00.000Z", "Asia/Manila")).toBe("2026-06-16");
    expect(rowDay("2026-06-15 20:00", "Asia/Manila")).toBe("2026-06-15");
    expect(rowDay("2026-06-15", "Asia/Manila")).toBe("2026-06-15");
  });
});

describe("suggestRange", () => {
  const days = ["2026-01-01", "2026-06-01", "2026-06-02", "2026-06-03", "2026-06-03"];
  it("runs from today as far as fits, never splitting a day", () => {
    expect(suggestRange(days, "2026-06-01", 3)).toEqual({ from: "2026-06-01", to: "2026-06-02" });
    expect(suggestRange(days, "2026-06-01", 9)).toEqual({ from: "2026-06-01", to: "2026-06-03" });
  });
  it("offers the latest dates when everything is in the past", () => {
    expect(suggestRange(days, "2027-01-01", 3)).toEqual({ from: "2026-06-02", to: "2026-06-03" });
  });
});
