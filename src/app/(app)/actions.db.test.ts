import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { keepFound } from "@/lib/library";
import { loadSettings } from "@/lib/settings-data";
import { createTestClient, resetDatabase } from "@/test/db";

import { dismissMissedPosting, rememberDashboardPeriod, rememberQuietDays, restoreMissedPosting } from "./actions";

// The dashboard's actions run against the test database, signed in.
const db = vi.hoisted(() => ({ client: undefined as ReturnType<typeof createTestClient> | undefined }));
vi.mock("@/lib/prisma", async () => {
  const { createTestClient } = await import("@/test/db");
  db.client = createTestClient();
  return { prisma: db.client };
});
vi.mock("@/lib/auth/session", () => ({
  getSession: async () => ({ persistent: false, issuedAt: new Date(), expiresAt: new Date(Date.now() + 60_000) }),
}));

const prisma = () => db.client!;

beforeEach(async () => {
  await resetDatabase(prisma());
});
afterAll(() => prisma().$disconnect());

describe("the dashboard's settings", () => {
  it("remembers the period (E9-8)", async () => {
    expect(await rememberDashboardPeriod({ period: "90d" })).toEqual({ ok: true, data: null });
    expect((await loadSettings()).dashboardPeriod).toBe("90d");
  });

  it("remembers the follow-up threshold, within reason (E9-9)", async () => {
    expect(await rememberQuietDays({ days: 14 })).toEqual({ ok: true, data: null });
    expect((await loadSettings()).quietDays).toBe(14);
    expect(await rememberQuietDays({ days: 0 })).toMatchObject({ ok: false });
    expect(await rememberQuietDays({ days: 365 })).toMatchObject({ ok: false });
    expect((await loadSettings()).quietDays).toBe(14);
  });
});

describe("You may have missed (jobauto fork)", () => {
  it("dismisses a posting from the card, and Undo puts it back as it was: in the Archive, not opened, with its text", async () => {
    const search = await prisma().postingSearch.create({ data: { query: { keywords: "reporting" } }, select: { id: true } });
    const found = { source: "JSEARCH", externalId: "a", title: "EMIR Analyst", company: "Employer", place: "Hamburg", remote: null, salary: "", postedAt: null, url: "https://jobs.example/a", via: "", description: "The whole ad.", complete: true };
    await keepFound(search.id, "JSEARCH", [found], { now: new Date("2026-11-01T10:00:00.000Z") });
    const archivedAt = new Date("2026-12-01T10:00:00.000Z");
    const { id } = await prisma().posting.update({ where: { source_externalId: { source: "JSEARCH", externalId: "a" } }, data: { archivedAt }, select: { id: true } });
    const row = () => prisma().posting.findUniqueOrThrow({ where: { id }, select: { dismissedAt: true, archivedAt: true, seenAt: true, description: true, complete: true } });

    const dismissed = await dismissMissedPosting({ postingId: id });
    expect(dismissed).toEqual({ ok: true, data: { seenAt: null, archivedAt: archivedAt.toISOString(), description: "The whole ad.", complete: true } });
    // As Positions' Dismiss: out of the Archive, opened, and trimmed.
    expect(await row()).toMatchObject({ dismissedAt: expect.any(Date), archivedAt: null, seenAt: expect.any(Date), description: "", complete: false });

    if (!dismissed.ok) throw new Error("not dismissed");
    expect(await restoreMissedPosting({ postingId: id, ...dismissed.data })).toEqual({ ok: true, data: null });
    expect(await row()).toEqual({ dismissedAt: null, archivedAt, seenAt: null, description: "The whole ad.", complete: true });

    // Only a dismissed posting is put back, and only one still kept is dismissed.
    expect(await restoreMissedPosting({ postingId: id, ...dismissed.data, description: "Something else." })).toMatchObject({ ok: false });
    expect((await row()).description).toBe("The whole ad.");
    expect(await dismissMissedPosting({ postingId: "gone" })).toEqual({ ok: false, error: "That posting is no longer kept." });
  });
});
