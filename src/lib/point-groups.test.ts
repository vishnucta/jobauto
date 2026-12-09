import { describe, expect, it } from "vitest";

import { hasHeadings, headingLine, headingText, isHeadingLine, pointGroups, withOwnHeadings } from "./point-groups";

describe("pointGroups (jobauto fork)", () => {
  it("puts each point under the sub-heading before it, and points before any heading in a group without one", () => {
    const lines = ["Opened the books", "## Bank accounting", "Reconciled 12 accounts", "Cleared open items", "## Reporting", "Closed the month in 5 days"];
    expect(pointGroups(lines).map((group) => [group.heading, group.points.map((point) => point.text)])).toEqual([
      [null, ["Opened the books"]],
      ["Bank accounting", ["Reconciled 12 accounts", "Cleared open items"]],
      ["Reporting", ["Closed the month in 5 days"]],
    ]);
    expect(hasHeadings(lines)).toBe(true);
    expect(hasHeadings(["One", "Two"])).toBe(false);
  });

  it("knows a sub-heading by its mark only", () => {
    expect(isHeadingLine("## Reporting")).toBe(true);
    expect(isHeadingLine("#1 in sales")).toBe(false);
    expect(headingText(headingLine("Reporting"))).toBe("Reporting");
  });
describe("withOwnHeadings (jobauto fork)", () => {
  const own = "## Bank accounting\nReconciled 12 accounts\n## Reporting\nClosed the month";
  it("keeps the role's own sub-headings, also translated in place, and drops one the model made up", () => {
    expect(withOwnHeadings("## bank accounting\nReconciled the accounts\n## Reporting\nClosed the month", own)).toBe("## Bank accounting\nReconciled the accounts\n## Reporting\nClosed the month");
    expect(withOwnHeadings("## Bankbuchhaltung\nKonten abgestimmt\n## Berichtswesen\nMonat abgeschlossen", own)).toBe("## Bankbuchhaltung\nKonten abgestimmt\n## Berichtswesen\nMonat abgeschlossen");
    expect(withOwnHeadings("## Leadership\nReconciled the accounts\nClosed the month", own)).toBe("Reconciled the accounts\nClosed the month");
    expect(withOwnHeadings("## Invented\nOne point", "One point\nAnother")).toBe("One point");
  });
  it("drops a sub-heading left without a point under it", () => {
    expect(withOwnHeadings("## Bank accounting\n## Reporting\nClosed the month", own)).toBe("## Reporting\nClosed the month");
    expect(withOwnHeadings("## Bank accounting\nReconciled\n## Reporting", own)).toBe("## Bank accounting\nReconciled");
  });
});
});
