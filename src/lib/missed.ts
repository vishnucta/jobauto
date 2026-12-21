import { fieldLabel, STILL_OPEN } from "@/lib/field-match";
import { libraryHref } from "@/lib/job-search/search";
import { byBestFit, fitWords, passes, type Coverage } from "@/lib/posting-coverage";
import type { TodayItem } from "@/lib/today";

// You may have missed (jobauto fork): she runs many searches, and a good
// posting can slip through: found, but never opened, or opened once and then
// left until it moved to the Archive. The dashboard's card lists those again,
// and only the ones with a good score: at least half of the requirements
// covered. One that isn't scored yet stays out, in her field or not. The
// best score comes first, so she sees which is worth opening; one about to
// leave Positions says so. Nothing here reads the database (missed-data.ts does),
// so the browser shares it.

const DAY_MS = 24 * 60 * 60 * 1000;

/** A posting found this recently isn't missed yet: she may still be going through that search. */
export const UNOPENED_AFTER_DAYS = 2;
/** "About to move to the Archive": this many days left, or fewer. */
export const ARCHIVE_SOON_DAYS = 5;
/** One in the Archive counts while it moved there this recently, or a search found it again this recently: an older ad is likely filled. */
export const ARCHIVED_WITHIN_DAYS = 30;
/** Rows the card shows before "Show all". */
export const MISSED_SHOWN = 5;

/** Why a posting is on the list: about to move to the Archive, never opened, or in the Archive already. */
export type MissedWhy = "soon" | "unopened" | "archived";

export type MissedPosting = {
  postingId: string;
  /** Its postingKey(), which Positions opens it by (?focus=). */
  key: string;
  /** The job agent's find of it, when the agent scored it too: Do today may list it already. */
  candidateId: string | null;
  title: string;
  company: string;
  coverage: Coverage;
  /** Her field's words mark it (a word match until it's scored). */
  inField: boolean;
  why: MissedWhy;
  /** She opened it in Positions, and did nothing with it. */
  opened: boolean;
  /** Whole days before it moves to the Archive; null once it is there. */
  daysLeft: number | null;
  /** Whole days since Positions first kept it. */
  foundDays: number;
  /** Whole days in the Archive; null while it is in Positions. */
  archivedDays: number | null;
  /** In the Archive, and a search found it again since. */
  foundAgain: boolean;
  /** How many searches found it. */
  searches: number;
  /** Posted more than 30 days ago, or with no date. */
  stale: boolean;
  /** Its application being written already. */
  jobId: string | null;
};

const wholeDays = (ms: number) => Math.max(0, Math.floor(ms / DAY_MS));

/**
 * Whole days before an untouched posting moves to the Archive, counted as
 * archive.ts counts: the setting's days after a search last found it, or
 * after she moved it back. 0 when the next check moves it.
 */
export function daysUntilArchive({ lastFoundAt, movedBackAt }: { lastFoundAt: Date; movedBackAt: Date | null }, archiveAfterDays: number, now: Date): number {
  const from = Math.max(lastFoundAt.getTime(), movedBackAt?.getTime() ?? 0);
  return Math.max(0, Math.ceil((from + archiveAfterDays * DAY_MS - now.getTime()) / DAY_MS));
}

/** The dates the list goes by, as the database keeps them. */
export type MissedDates = { createdAt: Date; lastFoundAt: Date; seenAt: Date | null; archivedAt: Date | null; movedBackAt: Date | null };

/**
 * Whether a posting she neither saved, applied for nor dismissed was missed,
 * and how: in the Archive (moved there lately, or found again lately), about
 * to move there, or never opened for a couple of days. Null when it wasn't.
 */
export function missedWhy(dates: MissedDates, archiveAfterDays: number, now: Date): Pick<MissedPosting, "why" | "opened" | "daysLeft" | "foundDays" | "archivedDays" | "foundAgain"> | null {
  const foundDays = wholeDays(now.getTime() - dates.createdAt.getTime());
  const opened = dates.seenAt !== null;
  if (dates.archivedAt) {
    const lately = (date: Date) => now.getTime() - date.getTime() <= ARCHIVED_WITHIN_DAYS * DAY_MS;
    const foundAgain = dates.lastFoundAt > dates.archivedAt;
    if (!lately(dates.archivedAt) && !(foundAgain && lately(dates.lastFoundAt))) return null;
    return { why: "archived", opened, daysLeft: null, foundDays, archivedDays: wholeDays(now.getTime() - dates.archivedAt.getTime()), foundAgain };
  }
  const daysLeft = daysUntilArchive(dates, archiveAfterDays, now);
  const rest = { opened, daysLeft, foundDays, archivedDays: null, foundAgain: false };
  if (daysLeft <= ARCHIVE_SOON_DAYS) return { why: "soon", ...rest };
  return !opened && foundDays >= UNOPENED_AFTER_DAYS ? { why: "unopened", ...rest } : null;
}

/** Worth her time: a good score, at least half of the requirements covered. Not scored yet, or an ad with no requirements to check, stays out, in her field or not. */
export const worthShowing = ({ coverage }: Pick<MissedPosting, "coverage">): boolean => passes(coverage, "half");

/**
 * The best score first, as Positions' Best fit orders them: the larger share
 * of requirements covered, then fewer missing must-haves; one not scored yet
 * comes after every scored one. At the same score, what is about to move to
 * the Archive first, the soonest on top, then the newest found.
 */
export function byMissedOrder(a: MissedPosting, b: MissedPosting): number {
  const fit = byBestFit({ coverage: a.coverage, at: 0 }, { coverage: b.coverage, at: 0 });
  if (fit !== 0) return fit;
  const soon = Number(b.why === "soon") - Number(a.why === "soon");
  if (soon !== 0) return soon;
  if (a.why === "soon" && a.daysLeft !== b.daysLeft) return (a.daysLeft ?? 0) - (b.daysLeft ?? 0);
  return a.foundDays - b.foundDays;
}

/** The list without what Do today shows already: a posting in her field, or the agent's match of the same posting. */
export function missedWithout(missed: readonly MissedPosting[], today: readonly TodayItem[]): MissedPosting[] {
  const postings = new Set(today.flatMap((item) => (item.kind === "field" ? [item.postingId] : [])));
  const candidates = new Set(today.flatMap((item) => (item.kind === "prepare" ? [item.candidateId] : [])));
  return missed.filter((posting) => !postings.has(posting.postingId) && !(posting.candidateId && candidates.has(posting.candidateId)));
}

const days = (count: number) => (count === 1 ? "1 day" : `${count} days`);

/** "Moves to the Archive in 2 days", for one about to. */
export function archiveSoonLine(daysLeft: number): string {
  return daysLeft <= 0 ? "Moves to the Archive today" : daysLeft === 1 ? "Moves to the Archive tomorrow" : `Moves to the Archive in ${daysLeft} days`;
}

/**
 * A row's second line: its score in words, beside the row's ring ("7/9"),
 * and why it's on the list. `warnings` are what to act on first: that it is
 * about to leave Positions, or that the ad is old enough to check it is
 * still open.
 */
export function missedLine(posting: MissedPosting): { parts: string[]; warnings: string[] } {
  const parts = [posting.coverage.total > 0 ? fitWords(posting.coverage) : "Not scored yet"];
  if (posting.inField) parts.push(fieldLabel(posting.coverage));
  if (posting.why === "archived") {
    parts.push(posting.archivedDays === 0 ? "Moved to the Archive today" : `In the Archive for ${days(posting.archivedDays ?? 0)}`);
    if (posting.foundAgain) parts.push("Found again since");
  } else {
    const found = posting.foundDays === 0 ? "today" : `${days(posting.foundDays)} ago`;
    parts.push(`${posting.opened ? "Opened, then left" : "Not opened yet"} · found ${found}${posting.searches > 1 ? ` by ${posting.searches} searches` : ""}`);
  }
  return { parts, warnings: [...(posting.why === "soon" ? [archiveSoonLine(posting.daysLeft ?? 0)] : []), ...(posting.stale ? [STILL_OPEN] : [])] };
}

/** Where Positions opens it: New, All open or the Archive, with the posting itself selected. */
export function missedHref(posting: Pick<MissedPosting, "why" | "opened" | "key">): string {
  const list = libraryHref(posting.why === "archived" ? { tab: "archive" } : posting.opened ? {} : { show: "new" });
  return `${list}${list.includes("?") ? "&" : "?"}focus=${encodeURIComponent(posting.key)}`;
}

/** The card's line beside its heading: how many, and what they are. */
export const missedSummary = (count: number): string => (count === 1 ? "1 good match you haven't opened or acted on" : `${count} good matches you haven't opened or acted on, best score first`);
