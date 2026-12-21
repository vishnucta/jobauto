import "server-only";

import { JobStatus } from "@/generated/prisma/enums";
import { hasFieldProfile, herGerman } from "@/lib/field-data";
import { checkStillOpen, fieldMatch } from "@/lib/field-match";
import { germanFit, textForGerman } from "@/lib/german-need";
import { postingKey, type ShownPosting } from "@/lib/job-search/search";
import { withStates } from "@/lib/library";
import { ARCHIVE_SOON_DAYS, ARCHIVED_WITHIN_DAYS, byMissedOrder, missedWhy, UNOPENED_AFTER_DAYS, worthShowing, type MissedPosting } from "@/lib/missed";
import { prepareJobKey } from "@/lib/posting-application";
import { coverageOf } from "@/lib/posting-coverage";
import { dismissPosting, foundFromPosting, unmarkPosting } from "@/lib/postings";
import { prisma } from "@/lib/prisma";
import { loadSettings } from "@/lib/settings-data";

// You may have missed (missed.ts, jobauto fork), read from the database: the
// postings Positions and its Archive keep that she never opened, or opened
// and left, and that are worth showing again. Only what is kept already is
// read: nothing here asks a job portal or an AI model. The card's Dismiss and
// its Undo are here too.

const DAY_MS = 24 * 60 * 60 * 1000;

/** How many of the most recently found are weighed. */
const WEIGHED = 1500;

/**
 * The missed postings in the card's order, the best score first, each with the posting itself (for
 * the connector, which lists them as Positions' rows). Left out: one she
 * saved, applied for (also from the same link) or dismissed, one the job
 * agent drafted or she dismissed there, a scored low fit, and one that needs
 * far more German than she has.
 */
export async function readMissed(now = new Date()): Promise<{ posting: ShownPosting; missed: MissedPosting }[]> {
  const [{ archiveAfterDays }, inFieldProfile, german] = await Promise.all([loadSettings(), hasFieldProfile(), herGerman()]);
  const before = (days: number) => new Date(now.getTime() - days * DAY_MS);
  const rows = await prisma.posting.findMany({
    where: {
      mergedIntoId: null,
      removedAt: null,
      dismissedAt: null,
      savedAt: null,
      applicationId: null,
      // Wider than missedWhy by a little; it decides.
      OR: [
        { archivedAt: { not: null }, OR: [{ archivedAt: { gte: before(ARCHIVED_WITHIN_DAYS + 1) } }, { lastFoundAt: { gte: before(ARCHIVED_WITHIN_DAYS + 1) } }] },
        { archivedAt: null, seenAt: null, createdAt: { lte: before(UNOPENED_AFTER_DAYS) } },
        { archivedAt: null, lastFoundAt: { lte: before(archiveAfterDays - ARCHIVE_SOON_DAYS - 1) } },
      ],
    },
    include: { _count: { select: { finds: true } } },
    orderBy: [{ lastFoundAt: "desc" }, { id: "asc" }],
    take: WEIGHED,
  });
  const rowOf = new Map(rows.map((row) => [postingKey(row), row]));
  const candidates = rows.flatMap((row) => {
    const why = missedWhy(row, archiveAfterDays, now);
    if (!why) return [];
    const found = foundFromPosting(row);
    // Far more German than she has: Positions hides those too, until shown.
    return germanFit(textForGerman(found), german).verdict === "out" ? [] : [{ found, why }];
  });
  const whyOf = new Map(candidates.map(({ found, why }) => [postingKey(found), why]));
  const shown = await withStates(candidates.map(({ found }) => found));
  const list = shown.flatMap((posting) => {
    const { state } = posting;
    if (state.postingId === null || state.applicationId !== null || state.dismissed || state.saved) return [];
    // The agent's draft of it is in Do today; one she dismissed on its screen stays off.
    if (state.agent && state.agent.status !== "SCORED") return [];
    const key = postingKey(posting);
    const missed: MissedPosting = {
      postingId: state.postingId,
      key,
      candidateId: state.agent?.candidateId ?? null,
      title: posting.title.trim() || "Untitled posting",
      company: posting.company.trim(),
      coverage: coverageOf(state.score),
      inField: inFieldProfile && fieldMatch(posting) !== null,
      ...whyOf.get(key)!,
      searches: rowOf.get(key)?._count.finds ?? 0,
      stale: checkStillOpen(posting.postedAt, now),
      jobId: null,
    };
    return worthShowing(missed) ? [{ posting, missed }] : [];
  });
  // An application being written for one already, so its row follows it.
  const writing = await prisma.job.findMany({
    where: { key: { in: list.map(({ missed }) => prepareJobKey(missed.postingId)) }, status: { in: [JobStatus.QUEUED, JobStatus.RUNNING] } },
    orderBy: { createdAt: "desc" },
    select: { id: true, key: true },
  });
  const jobFor = new Map(writing.map((job) => [job.key, job.id]));
  return list.map(({ posting, missed }) => ({ posting, missed: { ...missed, jobId: jobFor.get(prepareJobKey(missed.postingId)) ?? null } })).sort((a, b) => byMissedOrder(a.missed, b.missed));
}

/** The dashboard's list (missed.ts): what she may have missed, the best score first. */
export async function loadMissed(now = new Date()): Promise<MissedPosting[]> {
  return (await readMissed(now)).map(({ missed }) => missed);
}

/** What Undo needs to put a dismissed posting back exactly as it was. */
export type MissedBefore = { seenAt: string | null; archivedAt: string | null; description: string; complete: boolean };

/**
 * Dismiss, from the card: as Positions' Dismiss, so no search brings it back.
 * Answers with what Dismiss changes besides, for Undo: whether it was opened,
 * whether it was in the Archive, and its text, which a dismissed posting
 * doesn't keep.
 */
export async function dismissMissed(postingId: string): Promise<MissedBefore | null> {
  const row = await prisma.posting.findUnique({ where: { id: postingId } });
  if (!row) return null;
  await dismissPosting(foundFromPosting(row));
  return { seenAt: row.seenAt?.toISOString() ?? null, archivedAt: row.archivedAt?.toISOString() ?? null, description: row.description, complete: row.complete };
}

/** Undo of the card's Dismiss: back where it was, in Positions or the Archive, opened or not, with its text. Only for one still dismissed. */
export async function restoreMissed(postingId: string, before: MissedBefore): Promise<boolean> {
  const row = await prisma.posting.findUnique({ where: { id: postingId }, select: { source: true, externalId: true, dismissedAt: true } });
  if (!row?.dismissedAt) return false;
  await unmarkPosting(row, "dismissed");
  await prisma.posting.update({
    where: { id: postingId },
    data: { seenAt: before.seenAt ? new Date(before.seenAt) : null, archivedAt: before.archivedAt ? new Date(before.archivedAt) : null, description: before.description, complete: before.complete },
  });
  return true;
}
