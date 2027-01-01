import { countries } from "country-flag-icons";

// Flag-library codes that are not countries: the EU, user-assigned
// codes, and exceptionally reserved ones. Hyphenated codes are sub-regions.
const NOT_COUNTRIES = new Set(["EU", "XA", "XC", "XO", "AC", "TA"]);

/** Every ISO 3166-1 alpha-2 country the flag library can draw. */
export const COUNTRY_CODES: readonly string[] = countries.filter(
  (code) => /^[A-Z]{2}$/.test(code) && !NOT_COUNTRIES.has(code),
);

const KNOWN = new Set(COUNTRY_CODES);

/** Longest `country` param worth reading: every code plus a comma each. */
export const COUNTRY_PARAM_MAX = COUNTRY_CODES.length * 3;

/** Comma-separated `?country=` param to valid, unique codes. Unknown entries are dropped. */
export function parseCountries(raw: string | null | undefined): string[] {
  const codes = (raw ?? "")
    .slice(0, COUNTRY_PARAM_MAX)
    .split(",")
    .map((code) => code.trim().toUpperCase());
  return [...new Set(codes)].filter((code) => KNOWN.has(code));
}

export function countryName(code: string, locale: string): string {
  try {
    return new Intl.DisplayNames([locale], { type: "region" }).of(code.toUpperCase()) ?? code;
  } catch {
    return code;
  }
}

export type CountryOption = { code: string; name: string; /** Lowercase text the search box matches. */ search: string };

/** All countries named in `locale` and sorted by that name. */
export function countryOptions(locale: string): CountryOption[] {
  const local = new Intl.DisplayNames([locale], { type: "region" });
  const english = new Intl.DisplayNames(["en"], { type: "region" });
  const collator = new Intl.Collator(locale);
  return COUNTRY_CODES.map((code) => {
    const name = local.of(code) ?? code;
    return { code, name, search: `${name} ${english.of(code) ?? ""} ${code}`.toLowerCase() };
  }).sort((a, b) => collator.compare(a.name, b.name));
}
