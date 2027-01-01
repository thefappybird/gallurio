import { describe, expect, it } from "vitest";
import { COUNTRY_CODES, countryOptions, parseCountries } from "./countries";

describe("COUNTRY_CODES", () => {
  it("lists ISO countries only, not regions, unions or reserved codes", () => {
    expect(COUNTRY_CODES).toEqual(expect.arrayContaining(["PH", "US", "AE", "TH", "XK"]));
    for (const code of ["EU", "GB-ENG", "XA", "XC", "XO", "AC", "TA"]) expect(COUNTRY_CODES).not.toContain(code);
    expect(COUNTRY_CODES.length).toBeGreaterThan(240);
  });
});

describe("parseCountries", () => {
  it("normalizes, dedupes and drops anything that is not a country", () => {
    expect(parseCountries("ph, SG,ph,zz,$ne,")).toEqual(["PH", "SG"]);
    expect(parseCountries(undefined)).toEqual([]);
  });
});

describe("countryOptions", () => {
  it("names countries in the locale, sorted, and matches by English name and code too", () => {
    const options = countryOptions("fil");
    const names = options.map((o) => o.name);
    expect(names).toEqual([...names].sort(new Intl.Collator("fil").compare));
    const ph = options.find((o) => o.code === "PH")!;
    expect(ph.name).toBe("Pilipinas");
    expect(ph.search).toContain("philippines");
  });
});
