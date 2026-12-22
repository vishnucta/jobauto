import { z } from "zod";

import { LanguageLevel } from "@/generated/prisma/enums";
import { headingLine, isHeadingLine } from "@/lib/point-groups";
import { BASICS_FIELDS, type BasicsField } from "@/lib/profile";
import { levelRangeSchema } from "@/lib/profile-levels";

// A profile read from a resume file (E4-10, PRO-12), as the preview shows it
// and the import applies it. Anything the file's text doesn't contain is
// marked, so the preview can say "check this".

const span = {
  startYear: z.number().int().nullable(),
  startMonth: z.number().int().min(1).max(12).nullable(),
  endYear: z.number().int().nullable(),
  endMonth: z.number().int().min(1).max(12).nullable(),
  current: z.boolean(),
};
/** Words of an entry that aren't in the file, e.g. a company the model misspelled. */
const unverified = z.array(z.string());

// What the reading adds to a role's or project's points (jobauto fork). All of it is optional, so readings made
// before still read.
const points = {
  /** The lines of `bullets`, counted from 0, that aren't in the file word for word: the model changed them. */
  changedLines: z.array(z.number().int()).default([]),
  /** Spelling and grammar fixes the user asked for: the line, and how it reads fixed. `bullets` keeps the original. */
  fixes: z.array(z.object({ line: z.number().int(), fixed: z.string() })).default([]),
  /** Sub-headings suggested for points that have none: each with the lines it takes, by number. Never applied unasked. */
  groups: z.array(z.object({ heading: z.string(), lines: z.array(z.number().int()) })).default([]),
};

/** How much the reading may change the resume's words: nothing, or spelling and grammar. */
export const IMPORT_WORDINGS = ["as-is", "fix-spelling"] as const;
export type ImportWording = (typeof IMPORT_WORDINGS)[number];

/** The Basics fields as the import's review names them. */
export const BASICS_LABELS: Record<BasicsField, string> = {
  name: "Full name",
  headline: "Headline",
  email: "Email",
  phone: "Phone",
  dob: "Date of birth",
  street: "Street",
  houseNumber: "House number",
  postalCode: "Postal code",
  city: "City",
  country: "Country",
  summary: "About you",
};

export const importedProfileSchema = z.object({
  basics: z.partialRecord(z.enum(BASICS_FIELDS), z.string()),
  /** The candidate's own links (E36-1); absent in readings made before 1.16. */
  links: z.array(z.object({ label: z.string(), url: z.string() })).default([]),
  skills: z.array(z.object({ name: z.string(), found: z.boolean() })),
  languages: z.array(z.object({ name: z.string(), level: z.enum(LanguageLevel), levelGiven: z.boolean() })),
  experience: z.array(
    // descriptor: absent in readings from before #257; volunteering: from before #294.
    z.object({
      role: z.string(),
      company: z.string(),
      location: z.string(),
      descriptor: z.string().default(""),
      volunteering: z.boolean().default(false),
      bullets: z.string(),
      skills: z.array(z.string()),
      ...span,
      unverified,
      ...points,
    }),
  ),
  /** Absent in readings made before projects (PRO-13). */
  projects: z
    .array(z.object({ name: z.string(), link: z.string(), bullets: z.string(), skills: z.array(z.string()), ...span, unverified, ...points }))
    .default([]),
  education: z.array(z.object({ degree: z.string(), school: z.string(), notes: z.string(), ...span, unverified })),
  /** Absent in readings made before certifications (#293). */
  certifications: z
    .array(
      z.object({
        name: z.string(),
        issuer: z.string(),
        year: z.number().nullable(),
        month: z.number().nullable(),
        expiryYear: z.number().nullable(),
        expiryMonth: z.number().nullable(),
        credentialId: z.string(),
        link: z.string(),
        unverified,
      }),
    )
    .default([]),
  /** Absent in readings made before publications (#218). */
  publications: z.array(z.object({ citation: z.string(), link: z.string(), unverified })).default([]),
  references: z.array(
    z.object({ name: z.string(), relation: z.string(), company: z.string(), email: z.string(), phone: z.string(), unverified }),
  ),
  /** Other titled lists in the file, such as Achievements (jobauto fork): they become sections of the profile's own, an item per line. */
  sections: z.array(z.object({ title: z.string(), items: z.array(z.string()), unverified })).default([]),
  /** The summary with its spelling fixed, when the user asked for that and something changed. */
  summaryFix: z.string().nullable().default(null),
  /** What the user chose before the reading. */
  wording: z.enum(IMPORT_WORDINGS).default("as-is"),
  /** What the model gave that wasn't kept, and why (#371): "Country “Oregon”: not a country". Absent in older readings. */
  leftOut: z.array(z.string()).default([]),
  /** The levels it points to (E24-3), for a profile without them; absent in readings made before. */
  levels: levelRangeSchema.nullable().default(null),
});
export type ImportedProfile = z.infer<typeof importedProfileSchema>;

/** Merge into the profile (what the file says wins) or replace it (decided 29 September 2026). */
export type ImportMode = "merge" | "replace";

/** The steps of reading a resume, as the progress shows them. */
export const IMPORT_PROFILE_STEPS = ["Reading your resume", "Sorting it into your profile", "Checking every point against your file"] as const;

/**
 * What the user chose in the review (jobauto fork): the spelling fixes to leave out, by key ("summary",
 * "experience:2:5" for role 2's line 5, "project:0:1"), and the roles whose suggested sub-headings to take, by number.
 */
export type ImportChoices = { keepOriginal?: readonly string[]; acceptGroups?: readonly number[] };

/** Every spelling fix's key: what `keepOriginal` holds when none of them is wanted. */
export const allFixKeys = (profile: ImportedProfile): string[] => [
  ...(profile.summaryFix ? ["summary"] : []),
  ...profile.experience.flatMap((entry, index) => entry.fixes.map((fix) => fixKey("experience", index, fix.line))),
  ...profile.projects.flatMap((entry, index) => entry.fixes.map((fix) => fixKey("project", index, fix.line))),
];

/** A spelling fix's key in `ImportChoices.keepOriginal`. */
export const fixKey = (kind: "experience" | "project", entry: number, line: number) => `${kind}:${entry}:${line}`;

/**
 * The read profile with the user's choices worked in, ready to apply: each fix that wasn't declined replaces its
 * line, and an accepted suggestion puts its sub-headings between the points. The text always comes from the reading
 * itself, never from the browser. Without choices, every fix is taken and no suggestion is.
 */
export function resolveImport(profile: ImportedProfile, { keepOriginal = [], acceptGroups = [] }: ImportChoices = {}): ImportedProfile {
  const kept = new Set(keepOriginal);
  const lines = (kind: "experience" | "project", entry: number, item: { bullets: string; fixes: { line: number; fixed: string }[] }) => {
    const all = item.bullets.split("\n");
    for (const fix of item.fixes) {
      if (fix.line >= 0 && fix.line < all.length && !kept.has(fixKey(kind, entry, fix.line)) && fix.fixed.trim()) all[fix.line] = fix.fixed.trim();
    }
    return all;
  };
  return {
    ...profile,
    basics: profile.summaryFix && !kept.has("summary") && profile.basics.summary ? { ...profile.basics, summary: profile.summaryFix } : profile.basics,
    summaryFix: null,
    experience: profile.experience.map((item, entry) => {
      const all = lines("experience", entry, item);
      const grouped = acceptGroups.includes(entry) && validGroups(item.groups, all) ? item.groups.flatMap((group) => [headingLine(group.heading), ...group.lines.map((line) => all[line])]) : all;
      return { ...item, bullets: grouped.join("\n"), fixes: [], groups: [], changedLines: [] };
    }),
    projects: profile.projects.map((item, entry) => ({ ...item, bullets: lines("project", entry, item).join("\n"), fixes: [], groups: [], changedLines: [] })),
  };
}

/**
 * Whether suggested sub-headings can be trusted with the points: the points have no sub-headings yet, there are two
 * to five groups with a short heading each, and between them they take every line exactly once, each group's lines
 * in the order they have. So a suggestion can only ever sort the points under headings, never drop, repeat or
 * rewrite one.
 */
export function validGroups(groups: readonly { heading: string; lines: readonly number[] }[], lines: readonly string[]): boolean {
  if (groups.length < 2 || groups.length > 5 || lines.length < 3 || lines.some(isHeadingLine)) return false;
  const taken = groups.flatMap((group) => group.lines);
  if (taken.length !== lines.length || [...taken].sort((a, b) => a - b).some((line, index) => line !== index)) return false;
  if (groups.some((group) => group.lines.some((line, index) => index > 0 && line <= group.lines[index - 1]))) return false;
  return groups.every((group) => group.lines.length > 0 && group.heading.trim().length > 0 && group.heading.trim().split(/\s+/).length <= 6 && !group.heading.includes("\n"));
}

/** "3 roles, 1 project, 12 skills…": what a preview holds, for the page and the toast. */
export function importCounts(profile: ImportedProfile): string {
  const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
  return [
    plural(profile.experience.length, "role", "roles"),
    plural(profile.projects.length, "project", "projects"),
    plural(profile.education.length, "degree", "degrees"),
    // Optional and rare: only said when there are some (#293, #218).
    ...(profile.certifications.length > 0 ? [plural(profile.certifications.length, "certification", "certifications")] : []),
    ...(profile.publications.length > 0 ? [plural(profile.publications.length, "publication", "publications")] : []),
    plural(profile.skills.length, "skill", "skills"),
    plural(profile.languages.length, "language", "languages"),
    plural(profile.references.length, "reference", "references"),
  ].join(", ");
}
