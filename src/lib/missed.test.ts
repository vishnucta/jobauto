import { describe, expect, it } from "vitest";

import { archiveSoonLine, byMissedOrder, daysUntilArchive, missedHref, missedLine, missedSummary, missedWhy, missedWithout, worthShowing, type MissedDates, type MissedPosting } from "./missed";
import type { TodayItem } from "./today";

// You may have missed (jobauto fork): what counts, the order and the wording,
// with made-up postings.

const now = new Date("2026-12-21T10:00:00.000Z");
const ago = (days: number) => new Date(now.getTime() - days * 86_400_000);
const dates = (extra: Partial<MissedDates> = {}): MissedDates => ({ createdAt: ago(10), lastFoundAt: ago(10), seenAt: null, archivedAt: null, movedBackAt: null, ...extra });
const cover = (hit: number, total: number) => ({ hit, total, mustMissing: 0 });
const posting = (id: string, extra: Partial<MissedPosting> = {}): MissedPosting => ({
  postingId: id,
  key: `JSEARCH:${id}`,
  candidateId: null,
  title: "Transaction Reporting Analyst",
  company: `Employer ${id}`,
  coverage: cover(0, 0),
  inField: true,
  why: "unopened",
  opened: false,
  daysLeft: 20,
  foundDays: 10,
  archivedDays: null,
  foundAgain: false,
  searches: 1,
  stale: false,
  jobId: null,
  ...extra,
});

describe("days before the Archive", () => {
  it("counts the setting's days from when a search last found it, as the Archive does", () => {
    expect(daysUntilArchive({ lastFoundAt: ago(10), movedBackAt: null }, 30, now)).toBe(20);
    expect(daysUntilArchive({ lastFoundAt: ago(29.5), movedBackAt: null }, 30, now)).toBe(1);
    // Past the day: the next hourly check moves it.
    expect(daysUntilArchive({ lastFoundAt: ago(31), movedBackAt: null }, 30, now)).toBe(0);
  });

  it("starts over when she moved it back", () => {
    expect(daysUntilArchive({ lastFoundAt: ago(40), movedBackAt: ago(3) }, 30, now)).toBe(27);
  });
});

describe("what was missed", () => {
  it("is a posting never opened, once it has been there a couple of days", () => {
    expect(missedWhy(dates({ createdAt: ago(1), lastFoundAt: ago(1) }), 30, now)).toBeNull();
    expect(missedWhy(dates({ createdAt: ago(2), lastFoundAt: ago(2) }), 30, now)).toMatchObject({ why: "unopened", opened: false, daysLeft: 28, foundDays: 2 });
  });

  it("is one she opened and left only when it is about to move to the Archive", () => {
    expect(missedWhy(dates({ seenAt: ago(9) }), 30, now)).toBeNull();
    expect(missedWhy(dates({ createdAt: ago(26), lastFoundAt: ago(26), seenAt: ago(20) }), 30, now)).toMatchObject({ why: "soon", opened: true, daysLeft: 4 });
    // Never opened and about to go says the more urgent of the two.
    expect(missedWhy(dates({ createdAt: ago(25), lastFoundAt: ago(25) }), 30, now)).toMatchObject({ why: "soon", opened: false, daysLeft: 5 });
    expect(missedWhy(dates({ createdAt: ago(24), lastFoundAt: ago(24) }), 30, now)).toMatchObject({ why: "unopened", daysLeft: 6 });
  });

  it("is one in the Archive while it moved there lately, or a search found it again since", () => {
    expect(missedWhy(dates({ createdAt: ago(50), lastFoundAt: ago(42), archivedAt: ago(12) }), 30, now)).toMatchObject({ why: "archived", daysLeft: null, archivedDays: 12, foundAgain: false });
    expect(missedWhy(dates({ createdAt: ago(90), lastFoundAt: ago(75), archivedAt: ago(45) }), 30, now)).toBeNull();
    expect(missedWhy(dates({ createdAt: ago(90), lastFoundAt: ago(3), archivedAt: ago(45) }), 30, now)).toMatchObject({ why: "archived", archivedDays: 45, foundAgain: true });
    // Found again, but that was long ago too.
    expect(missedWhy(dates({ createdAt: ago(120), lastFoundAt: ago(40), archivedAt: ago(45) }), 30, now)).toBeNull();
  });
});

describe("what is worth showing again", () => {
  it("is a posting in her field, or one with at least half of the requirements covered", () => {
    expect(worthShowing({ inField: true, coverage: cover(0, 0) })).toBe(true);
    expect(worthShowing({ inField: false, coverage: cover(4, 8) })).toBe(true);
    // Outside her field and never scored: nothing says it fits.
    expect(worthShowing({ inField: false, coverage: cover(0, 0) })).toBe(false);
    expect(worthShowing({ inField: false, coverage: cover(3, 8) })).toBe(false);
  });

  it("is never a scored low fit, in her field or not", () => {
    expect(worthShowing({ inField: true, coverage: cover(3, 8) })).toBe(false);
  });
});

describe("the order", () => {
  it("puts the best score first, wherever the posting is, and what isn't scored yet last", () => {
    const list = [
      posting("word-match"),
      posting("archived-strong", { why: "archived", daysLeft: null, archivedDays: 3, coverage: cover(8, 10) }),
      posting("soon-half", { why: "soon", daysLeft: 4, coverage: cover(5, 10) }),
      posting("good", { coverage: cover(6, 10) }),
      posting("good-must-missing", { coverage: { hit: 6, total: 10, mustMissing: 2 } }),
    ];
    expect(list.toSorted(byMissedOrder).map((entry) => entry.postingId)).toEqual(["archived-strong", "good", "good-must-missing", "soon-half", "word-match"]);
  });

  it("puts what is about to move to the Archive first at the same score, the soonest on top", () => {
    const list = [posting("later"), posting("soon-4", { why: "soon", daysLeft: 4 }), posting("soon-1", { why: "soon", daysLeft: 1 }), posting("archived", { why: "archived", daysLeft: null, archivedDays: 2, foundDays: 3 })];
    expect(list.toSorted(byMissedOrder).map((entry) => entry.postingId)).toEqual(["soon-1", "soon-4", "archived", "later"]);
  });

  it("puts the newer found first at the same fit", () => {
    const list = [posting("older", { foundDays: 12 }), posting("newer", { foundDays: 3 })];
    expect(list.toSorted(byMissedOrder).map((entry) => entry.postingId)).toEqual(["newer", "older"]);
  });
});

describe("with Do today", () => {
  it("leaves out a posting Do today lists already, as one in her field or as the agent's match", () => {
    const today: TodayItem[] = [
      { kind: "field", postingId: "a", title: "A", company: "", coverage: cover(0, 0), url: "", jobId: null, stale: false },
      { kind: "prepare", candidateId: "candidate-b", title: "B", company: "", coverage: cover(6, 8), url: "", jobId: null },
    ];
    const list = [posting("a"), posting("b", { candidateId: "candidate-b" }), posting("c", { candidateId: "candidate-c" }), posting("d")];
    expect(missedWithout(list, today).map((entry) => entry.postingId)).toEqual(["c", "d"]);
  });
});

describe("the wording", () => {
  it("says how it fits and why it's on the list", () => {
    expect(missedLine(posting("a", { searches: 3 }))).toEqual({ parts: ["Not scored yet", "In your field (word match)", "Not opened yet · found 10 days ago by 3 searches"], warnings: [] });
    expect(missedLine(posting("b", { inField: false, coverage: cover(5, 8), foundDays: 1 })).parts).toEqual(["Good fit", "Not opened yet · found 1 day ago"]);
    expect(missedLine(posting("c", { coverage: cover(7, 9), why: "archived", daysLeft: null, archivedDays: 12 })).parts).toEqual(["Strong fit", "In your field", "In the Archive for 12 days"]);
    expect(missedLine(posting("d", { why: "archived", daysLeft: null, archivedDays: 0, foundAgain: true })).parts).toEqual(["Not scored yet", "In your field (word match)", "Moved to the Archive today", "Found again since"]);
  });

  it("warns that one is about to leave Positions, and when to check the ad is still open", () => {
    expect(missedLine(posting("a", { why: "soon", opened: true, daysLeft: 2, stale: true }))).toEqual({
      parts: ["Not scored yet", "In your field (word match)", "Opened, then left · found 10 days ago"],
      warnings: ["Moves to the Archive in 2 days", "Check it is still open"],
    });
    expect(archiveSoonLine(1)).toBe("Moves to the Archive tomorrow");
    expect(archiveSoonLine(0)).toBe("Moves to the Archive today");
  });

  it("counts them beside the heading", () => {
    expect(missedSummary(1)).toBe("1 good match you haven't opened or acted on");
    expect(missedSummary(11)).toBe("11 good matches you haven't opened or acted on, best score first");
  });
});

describe("where Positions opens it", () => {
  it("is the list it is in, with the posting itself selected", () => {
    expect(missedHref({ why: "unopened", opened: false, key: "JSEARCH:a b" })).toBe("/jobs?show=new&focus=JSEARCH%3Aa%20b");
    expect(missedHref({ why: "soon", opened: true, key: "JSEARCH:a" })).toBe("/jobs?focus=JSEARCH%3Aa");
    expect(missedHref({ why: "soon", opened: false, key: "JSEARCH:a" })).toBe("/jobs?show=new&focus=JSEARCH%3Aa");
    expect(missedHref({ why: "archived", opened: true, key: "ADZUNA:9" })).toBe("/jobs?tab=archive&focus=ADZUNA%3A9");
  });
});
