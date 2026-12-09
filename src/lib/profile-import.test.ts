import { describe, expect, it } from "vitest";

import { allFixKeys, fixKey, importedProfileSchema, resolveImport, validGroups } from "./profile-import";

const dates = { startYear: null, startMonth: null, endYear: null, endMonth: null, current: false };
const profile = importedProfileSchema.parse({
  leftOut: [],
  levels: null,
  basics: { name: "Erika Mustermann", summary: "Accountant with with ten years in banking" },
  summaryFix: "Accountant with ten years in banking",
  wording: "fix-spelling",
  skills: [],
  languages: [],
  experience: [
    {
      role: "Accountant",
      company: "Beispiel GmbH",
      location: "",
      descriptor: "",
      volunteering: false,
      bullets: "Answered vendor queires\nReconciled 12 accounts\nClosed the month\nPrepared the audit file",
      skills: [],
      ...dates,
      unverified: [],
      fixes: [{ line: 0, fixed: "Answered vendor queries" }],
      groups: [
        { heading: "Reconciliation", lines: [1, 2] },
        { heading: "Audit", lines: [0, 3] },
      ],
    },
  ],
  projects: [{ name: "Ledger move", link: "", bullets: "Moved the the ledger", skills: [], ...dates, unverified: [], fixes: [{ line: 0, fixed: "Moved the ledger" }] }],
  education: [],
  certifications: [],
  publications: [],
  references: [],
});

describe("resolveImport (jobauto fork)", () => {
  it("takes every spelling fix and no suggested sub-headings unless told otherwise", () => {
    const result = resolveImport(profile, {});
    expect(result.basics.summary).toBe("Accountant with ten years in banking");
    expect(result.experience[0].bullets).toBe("Answered vendor queries\nReconciled 12 accounts\nClosed the month\nPrepared the audit file");
    expect(result.projects[0].bullets).toBe("Moved the ledger");
    expect(result.experience[0]).toMatchObject({ fixes: [], groups: [], changedLines: [] });
  });

  it("keeps the originals the user asked for, and puts accepted sub-headings between the points", () => {
    const result = resolveImport(profile, { keepOriginal: allFixKeys(profile), acceptGroups: [0] });
    expect(allFixKeys(profile)).toEqual(["summary", fixKey("experience", 0, 0), fixKey("project", 0, 0)]);
    expect(result.basics.summary).toBe("Accountant with with ten years in banking");
    expect(result.projects[0].bullets).toBe("Moved the the ledger");
    expect(result.experience[0].bullets).toBe("## Reconciliation\nReconciled 12 accounts\nClosed the month\n## Audit\nAnswered vendor queires\nPrepared the audit file");
  });

  it("puts a kept fix under its suggested sub-heading", () => {
    expect(resolveImport(profile, { acceptGroups: [0] }).experience[0].bullets).toContain("## Audit\nAnswered vendor queries\nPrepared the audit file");
  });
});

describe("validGroups (jobauto fork)", () => {
  const lines = ["One point", "Two points", "Three points", "Four points"];
  it("takes two to five short headings that hold every line once", () => {
    expect(validGroups([{ heading: "First", lines: [0, 2] }, { heading: "Second", lines: [1, 3] }], lines)).toBe(true);
  });
  it("refuses a line left out, used twice or made up, one group, a long heading, and points that have headings", () => {
    expect(validGroups([{ heading: "First", lines: [0, 1] }, { heading: "Second", lines: [3] }], lines)).toBe(false);
    expect(validGroups([{ heading: "First", lines: [0, 1, 2] }, { heading: "Second", lines: [2, 3] }], lines)).toBe(false);
    expect(validGroups([{ heading: "First", lines: [0, 1] }, { heading: "Second", lines: [2, 7] }], lines)).toBe(false);
    expect(validGroups([{ heading: "All", lines: [0, 1, 2, 3] }], lines)).toBe(false);
    expect(validGroups([{ heading: "A heading that goes on for far too long", lines: [0, 1] }, { heading: "Second", lines: [2, 3] }], lines)).toBe(false);
    expect(validGroups([{ heading: "First", lines: [0, 1] }, { heading: "Second", lines: [2, 3] }], ["## Mine", "a b", "c d", "e f"])).toBe(false);
  });
});
