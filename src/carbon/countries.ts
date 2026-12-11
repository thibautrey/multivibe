/**
 * Countries covered by the Energy-Charts `public_power` endpoint.
 *
 * The codes are the low-case bidding-zone identifiers the API expects in the
 * `country` query parameter. They are also the values persisted on an account's
 * carbon settings and in the saved daily snapshots, so they must never be
 * renamed: only add new entries.
 */
export type CarbonCountry = {
  code: string;
  name: string;
};

export const CARBON_COUNTRIES: readonly CarbonCountry[] = [
  { code: "at", name: "Austria" },
  { code: "ba", name: "Bosnia and Herzegovina" },
  { code: "be", name: "Belgium" },
  { code: "bg", name: "Bulgaria" },
  { code: "ch", name: "Switzerland" },
  { code: "cy", name: "Cyprus" },
  { code: "cz", name: "Czechia" },
  { code: "de", name: "Germany" },
  { code: "dk", name: "Denmark" },
  { code: "ee", name: "Estonia" },
  { code: "es", name: "Spain" },
  { code: "fi", name: "Finland" },
  { code: "fr", name: "France" },
  { code: "ge", name: "Georgia" },
  { code: "gr", name: "Greece" },
  { code: "hr", name: "Croatia" },
  { code: "hu", name: "Hungary" },
  { code: "ie", name: "Ireland" },
  { code: "it", name: "Italy" },
  { code: "lt", name: "Lithuania" },
  { code: "lu", name: "Luxembourg" },
  { code: "lv", name: "Latvia" },
  { code: "md", name: "Moldova" },
  { code: "me", name: "Montenegro" },
  { code: "mk", name: "North Macedonia" },
  { code: "nl", name: "Netherlands" },
  { code: "no", name: "Norway" },
  { code: "pl", name: "Poland" },
  { code: "pt", name: "Portugal" },
  { code: "ro", name: "Romania" },
  { code: "rs", name: "Serbia" },
  { code: "se", name: "Sweden" },
  { code: "si", name: "Slovenia" },
  { code: "sk", name: "Slovakia" },
  { code: "ua", name: "Ukraine" },
  { code: "uk", name: "United Kingdom" },
  { code: "xk", name: "Kosovo" },
];

const COUNTRY_BY_CODE = new Map(CARBON_COUNTRIES.map((country) => [country.code, country]));

/** Lower-cased, trimmed country code when it is a known European grid, else null. */
export function normalizeCarbonCountry(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const code = value.trim().toLowerCase();
  return COUNTRY_BY_CODE.has(code) ? code : null;
}

export function isCarbonCountry(code: unknown): code is string {
  return typeof code === "string" && COUNTRY_BY_CODE.has(code);
}

export function carbonCountryName(code: string): string {
  return COUNTRY_BY_CODE.get(code)?.name ?? code.toUpperCase();
}
