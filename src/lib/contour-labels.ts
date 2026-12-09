// The words the career-contour structure adds to a resume (jobauto fork):
// "Growth Path", "Accountabilities" and the labels before the contact
// details. English and German have their own; any other language gets the
// English ones, like the app around the document.

export type ContourLabels = {
  /** The section that lists the employers: "Professional Experience". */
  overview: string;
  /** One line of that list, before the employer's name: "Experience with". */
  experienceWith: string;
  /** The section with each employer in full: "Career Contour". */
  career: string;
  /** Before an employer's roles: "Growth Path". */
  growthPath: string;
  /** Above a role's points: "Accountabilities". */
  accountabilities: string;
  dateOfBirth: string;
  mobile: string;
  place: string;
  email: string;
  web: string;
};

const WORDS: Record<string, ContourLabels> = {
  en: {
    overview: "Professional Experience",
    experienceWith: "Experience with",
    career: "Career Contour",
    growthPath: "Growth Path",
    accountabilities: "Accountabilities",
    dateOfBirth: "Date of Birth",
    mobile: "Mobile",
    place: "Place",
    email: "Email",
    web: "Web",
  },
  de: {
    overview: "Berufserfahrung",
    experienceWith: "Tätigkeit bei",
    career: "Beruflicher Werdegang",
    growthPath: "Positionen",
    accountabilities: "Aufgaben und Verantwortung",
    dateOfBirth: "Geburtsdatum",
    mobile: "Mobil",
    place: "Wohnort",
    email: "E-Mail",
    web: "Web",
  },
};

/** The contour's words for a document's locale ("de", "en-US"). */
export const contourLabels = (locale: string): ContourLabels => WORDS[locale.slice(0, 2).toLowerCase()] ?? WORDS.en;

/** "17 April 1992" from "1992-04-17" in the locale's words, or "" when it isn't a full date. */
export function longDate(dob: string, locale: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dob.trim());
  if (!match) return "";
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (Number.isNaN(date.getTime()) || date.getUTCMonth() !== Number(match[2]) - 1) return "";
  return new Intl.DateTimeFormat(locale, { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).format(date);
}

/**
 * An employer's whole time, from its roles: "Oct 2022 – Apr 2026". `dates` is a role's printed range, `from` and
 * `until` say when it started and ended as numbers to compare (a role still held ends last), whatever order the
 * roles are in.
 */
export function employerDates(roles: readonly { dates: string; from: number; until: number }[]): string {
  const filled = roles.filter((role) => role.dates);
  if (filled.length === 0) return "";
  const first = filled.reduce((a, b) => (b.from < a.from ? b : a));
  const last = filled.reduce((a, b) => (b.until > a.until ? b : a));
  const start = first.dates.split(" – ")[0];
  const end = last.dates.split(" – ").at(-1)!;
  return start === end ? start : `${start} – ${end}`;
}

/** Roles next to each other at the same employer, as one employer with its roles. */
export function byEmployer<T extends { company: string }>(roles: readonly T[]): { company: string; roles: T[] }[] {
  const employers: { company: string; roles: T[] }[] = [];
  for (const role of roles) {
    const last = employers.at(-1);
    if (last && last.company && last.company.trim().toLowerCase() === role.company.trim().toLowerCase()) last.roles.push(role);
    else employers.push({ company: role.company, roles: [role] });
  }
  return employers;
}
