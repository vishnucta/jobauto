// Sub-headings among a role's or project's points (jobauto fork). A line that
// starts with "## " is a sub-heading, and the points after it belong to it:
//
//   ## Bank accounting and reconciliation
//   Managed daily reconciliations of multi-currency bank accounts.
//   ## Accounts payable
//   Reviewed corporate invoices and expense claims.
//
// They stay lines of the same text, so nothing else has to know about them:
// a resume draws them as bold lines with their points underneath.

/** What a sub-heading line starts with. */
export const HEADING_MARK = "## ";

/** Whether a line is a sub-heading: "## " and then some words. */
export const isHeadingLine = (line: string) => /^##\s+\S/.test(line.trim());

/** A sub-heading line's words, without its mark. */
export const headingText = (line: string) => line.trim().replace(/^##\s+/, "").trim();

/** A sub-heading as a line. */
export const headingLine = (text: string) => `${HEADING_MARK}${text.trim()}`;

/** A line as it reads: a sub-heading without its mark, a point as it is. */
export const pointText = (line: string) => (isHeadingLine(line) ? headingText(line) : line.trim());

export type PointGroup = {
  /** Null for points that come before any sub-heading. */
  heading: string | null;
  /** Its points, each with its place among all the lines. */
  points: { text: string; index: number }[];
  /** The sub-heading's own place among the lines, or null without one. */
  index: number | null;
};

/** The lines as groups: each sub-heading with the points that follow it. Empty lines are skipped. */
export function pointGroups(lines: readonly string[]): PointGroup[] {
  const groups: PointGroup[] = [];
  lines.forEach((line, index) => {
    const text = line.trim();
    if (!text) return;
    if (isHeadingLine(text)) {
      groups.push({ heading: headingText(text), points: [], index });
      return;
    }
    if (groups.length === 0) groups.push({ heading: null, points: [], index: null });
    groups.at(-1)!.points.push({ text, index });
  });
  return groups;
}

/** Whether any of the lines is a sub-heading. */
export const hasHeadings = (lines: readonly string[]) => lines.some(isHeadingLine);

/**
 * What to do with each line a model gave for a role whose own lines are `own` (text the AI rewrites, tailors or
 * translates): undefined keeps the line, a string puts that sub-heading in its place, null drops it. A sub-heading
 * stays only when it is one of the role's own: by its words, or, when the model kept as many as the role has (a
 * translation), by its place. One the model made up goes, and so does one left without a point under it.
 */
export function headingPlan(lines: readonly string[], own: readonly string[]): (string | null | undefined)[] {
  const known = own.filter(isHeadingLine).map(headingText);
  const byPlace = lines.filter(isHeadingLine).length === known.length;
  const plan = lines.map((line): string | null | undefined => {
    if (!isHeadingLine(line)) return undefined;
    const text = headingText(line);
    const match = known.find((heading) => heading.trim().toLowerCase() === text.trim().toLowerCase());
    return match ? headingLine(match) : byPlace && text ? headingLine(text) : null;
  });
  const kept = plan.flatMap((entry, index) => (entry === null ? [] : [index]));
  kept.forEach((index, place) => {
    const next = kept[place + 1];
    if (typeof plan[index] === "string" && (next === undefined || typeof plan[next] === "string")) plan[index] = null;
  });
  return plan;
}

/** A role's rewritten text with only its own sub-headings (`headingPlan`). */
export function withOwnHeadings(text: string, own: string): string {
  const lines = text.split("\n");
  if (!lines.some(isHeadingLine)) return text;
  const plan = headingPlan(lines, own.split("\n"));
  return lines.flatMap((line, index) => (plan[index] === undefined ? [line] : plan[index] === null ? [] : [plan[index] as string])).join("\n");
}
