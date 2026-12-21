import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { FoundPosting } from "@/lib/job-search/search";
import { createTestClient, resetDatabase, TEST_PROFILE_ID } from "@/test/db";

import { keepFound, markSeen } from "./library";
import { loadMissed, readMissed } from "./missed-data";
import { prepareJobKey } from "./posting-application";
import { dismissPosting, savePosting } from "./postings";

// You may have missed, read from the database (jobauto fork), with a made-up
// profile and made-up employers.

const db = vi.hoisted(() => ({ client: undefined as ReturnType<typeof createTestClient> | undefined }));
vi.mock("@/lib/prisma", async () => {
  const { createTestClient } = await import("@/test/db");
  db.client = createTestClient();
  return { prisma: db.client };
});
const prisma = () => db.client!;

const now = new Date("2026-12-21T10:00:00.000Z");
const ago = (days: number) => new Date(now.getTime() - days * 86_400_000);
const posting = (id: string, title: string, extra: Partial<FoundPosting> = {}): FoundPosting => ({
  source: "JSEARCH",
  externalId: id,
  title,
  company: `Employer ${id}`,
  place: "Hamburg",
  remote: null,
  salary: "",
  postedAt: "2026-12-10T00:00:00.000Z",
  url: `https://jobs.example/${id}`,
  via: "",
  description: "We are looking for a colleague. Our team works in English.",
  complete: true,
  ...extra,
});
/** A search that found these `days` ago, which is when Positions first kept them. */
const keep = async (found: FoundPosting[], days: number) => {
  const search = await prisma().postingSearch.create({ data: { query: { keywords: "reporting" } }, select: { id: true } });
  await keepFound(search.id, "JSEARCH", found, { now: ago(days) });
  await prisma().posting.updateMany({ where: { externalId: { in: found.map((entry) => entry.externalId) } }, data: { createdAt: ago(days) } });
};
const rowOf = (externalId: string) => prisma().posting.findUniqueOrThrow({ where: { source_externalId: { source: "JSEARCH", externalId } } });
const open = async (externalId: string) => markSeen([(await rowOf(externalId)).id], ago(1));
const archive = (externalId: string, days: number) => prisma().posting.update({ where: { source_externalId: { source: "JSEARCH", externalId } }, data: { archivedAt: ago(days) } });
const inField = () => prisma().profile.update({ where: { id: TEST_PROFILE_ID }, data: { headline: "Regulatory Reporting Analyst" } });
/** A breakdown covering `hit` of `total` requirements. */
const breakdown = (hit: number, total: number) => ({ factors: [], cap: null, requirements: Array.from({ length: total }, (_, index) => ({ text: `R${index}`, mustHave: false, covered: index < hit, evidence: null })) });
const score = (id: string, hit: number, total: number) =>
  prisma().postingScore.create({ data: { source: "JSEARCH", externalId: id, profileId: TEST_PROFILE_ID, score: 50, reasons: [], redFlags: [], scoredWith: "test", breakdown: breakdown(hit, total) } });
/** A good score for each: three of five requirements covered. */
const scoreAll = async (...postings: string[]) => {
  for (const id of postings) await score(id, 3, 5);
};
const ids = async () => (await loadMissed(now)).map((entry) => entry.key.replace("JSEARCH:", ""));

beforeEach(() => resetDatabase(prisma()));
afterAll(() => prisma().$disconnect());

describe("loadMissed", () => {
  it("is empty while nothing is kept", async () => {
    expect(await loadMissed(now)).toEqual([]);
  });

  it("lists what she never opened, what she opened and left that is about to move to the Archive, and what is in the Archive", async () => {
    await inField();
    await keep([posting("fresh", "MiFIR Reporting Analyst")], 1);
    await keep([posting("unopened", "Transaction Reporting Analyst"), posting("opened", "Regulatory Reporting Specialist")], 6);
    await keep([posting("leaving", "EMIR Analyst")], 27);
    await keep([posting("archived", "COREP Analyst")], 40);
    await keep([posting("long-gone", "Meldewesen Referent")], 120);
    await open("opened");
    await open("leaving");
    await archive("archived", 10);
    await archive("long-gone", 90);
    await scoreAll("fresh", "unopened", "opened", "leaving", "archived", "long-gone");

    const missed = await loadMissed(now);
    // All have the same score: what is about to move to the Archive first, then the newest found.
    expect(missed.map((entry) => entry.key)).toEqual(["JSEARCH:leaving", "JSEARCH:unopened", "JSEARCH:archived"]);
    expect(missed[0]).toMatchObject({ why: "soon", opened: true, daysLeft: 3, foundDays: 27, archivedDays: null, title: "EMIR Analyst", company: "Employer leaving", inField: true, searches: 1, jobId: null });
    expect(missed[1]).toMatchObject({ why: "unopened", opened: false, daysLeft: 24, foundDays: 6, postingId: (await rowOf("unopened")).id, candidateId: null });
    expect(missed[2]).toMatchObject({ why: "archived", daysLeft: null, archivedDays: 10, foundAgain: false });
  });

  it("goes by the days Settings gives untouched postings before the Archive", async () => {
    await inField();
    await keep([posting("a", "Transaction Reporting Analyst")], 10);
    await scoreAll("a");
    await open("a");
    expect(await ids()).toEqual([]);
    await prisma().setting.upsert({ where: { key: "archiveAfterDays" }, create: { key: "archiveAfterDays", value: "14" }, update: { value: "14" } });
    expect(await loadMissed(now)).toMatchObject([{ why: "soon", daysLeft: 4 }]);
  });

  it("keeps only what has a good score, at least half of the requirements covered, in her field or not", async () => {
    await inField();
    await keep(
      [
        posting("field", "Transaction Reporting Analyst"),
        posting("field-good", "Regulatory Reporting Specialist"),
        posting("field-low", "Meldewesen Referent"),
        posting("other-good", "Financial Analyst"),
        posting("other-low", "Accountant"),
        posting("other-unscored", "Product Designer"),
      ],
      5,
    );
    await score("field-good", 4, 5);
    await score("field-low", 1, 5);
    await score("other-good", 3, 5);
    await score("other-low", 2, 5);
    const missed = await loadMissed(now);
    // The best score first; a word match that isn't scored yet stays out.
    expect(missed.map((entry) => entry.key.replace("JSEARCH:", ""))).toEqual(["field-good", "other-good"]);
    expect(missed.map((entry) => entry.inField)).toEqual([true, false]);
    expect(missed[0].coverage).toEqual({ hit: 4, total: 5, mustMissing: 0 });
  });

  it("marks none as in her field while no profile is in it", async () => {
    await keep([posting("field", "Transaction Reporting Analyst"), posting("good", "Financial Analyst")], 5);
    await score("good", 3, 5);
    expect(await loadMissed(now)).toMatchObject([{ key: "JSEARCH:good", inField: false }]);
  });

  it("leaves out what she saved, applied for or dismissed, and what needs far more German than she has", async () => {
    await inField();
    await prisma().language.create({ data: { name: "German", level: "A2" } });
    await keep(
      [
        posting("saved", "Regulatory Reporting Specialist"),
        posting("applied", "Transaction Reporting Analyst"),
        posting("same-link", "MiFIR Reporting Analyst"),
        posting("dismissed", "Meldewesen Referent"),
        posting("german", "Reconciliation Analyst", { description: "Sie bringen verhandlungssichere Deutschkenntnisse (C1) mit." }),
        posting("left", "EMIR Analyst"),
      ],
      5,
    );
    await scoreAll("saved", "applied", "same-link", "dismissed", "german", "left");
    await savePosting(posting("saved", "Regulatory Reporting Specialist"));
    const application = await prisma().application.create({ data: { title: "Analyst", company: "Employer", role: "Analyst", status: "SENT" }, select: { id: true } });
    await prisma().posting.update({ where: { source_externalId: { source: "JSEARCH", externalId: "applied" } }, data: { applicationId: application.id } });
    // Applied for from the same link, before Positions kept it.
    await prisma().application.create({ data: { title: "Analyst", company: "Employer", role: "Analyst", status: "SENT", postingUrl: "https://jobs.example/same-link" } });
    await dismissPosting(posting("dismissed", "Meldewesen Referent"));
    expect(await ids()).toEqual(["left"]);
  });

  it("counts the searches that found it, says when to check it is still open, and follows an application being written", async () => {
    await inField();
    const found = posting("a", "Transaction Reporting Analyst", { postedAt: "2026-10-01T00:00:00.000Z" });
    await keep([found], 8);
    await keep([found], 4);
    await scoreAll("a");
    const { id } = await rowOf("a");
    await prisma().posting.update({ where: { id }, data: { createdAt: ago(8) } });
    await prisma().job.create({ data: { id: "job-1", type: "prepare-application", key: prepareJobKey(id), status: "RUNNING", input: {} } });
    expect(await loadMissed(now)).toMatchObject([{ searches: 2, stale: true, jobId: "job-1", foundDays: 8, daysLeft: 26 }]);
  });

  it("gives the connector each posting with its row", async () => {
    await inField();
    await keep([posting("a", "Transaction Reporting Analyst")], 5);
    await scoreAll("a");
    const [entry] = await readMissed(now);
    expect(entry.posting).toMatchObject({ externalId: "a", url: "https://jobs.example/a", state: { new: true, archived: false } });
    expect(entry.missed.key).toBe("JSEARCH:a");
  });
});
