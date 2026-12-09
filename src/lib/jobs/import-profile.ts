import "server-only";

import { z } from "zod";

import { JobStatus } from "@/generated/prisma/enums";
import { ActionError } from "@/lib/action";
import { getAiProvider } from "@/lib/ai";
import { loadTaskOptions } from "@/lib/ai/task-options";
import { extractProfile, fixSpelling, groupPoints } from "@/lib/ai/tasks";
import type { AIProvider } from "@/lib/ai/provider";
import type { TaskOptions } from "@/lib/ai/tasks";
import { hasHeadings } from "@/lib/point-groups";
import { IMPORT_PROFILE_STEPS, IMPORT_WORDINGS, importedProfileSchema, resolveImport, type ImportChoices, type ImportedProfile, type ImportMode } from "@/lib/profile-import";
import { applyImportedProfile } from "@/lib/profile-import-apply";
import { prisma } from "@/lib/prisma";
import { MAX_RESUME_CHARACTERS } from "@/lib/resume-text";

import { cancelJob, defineJob } from "./runner";

/**
 * Sorts a resume's text into a profile (E4-10, PRO-12). Nothing goes into
 * the profile here: the result waits in the job until the user merges or
 * replaces with it, and the job, with the resume's text, is deleted then.
 */
export const importProfileJob = defineJob({
  type: "import-profile",
  // wording: what the user chose before the reading (jobauto fork); readings queued before it take the resume as it is.
  input: z.object({ resume: z.string().trim().min(1).max(MAX_RESUME_CHARACTERS), wording: z.enum(IMPORT_WORDINGS).default("as-is") }),
  result: z.object({ profile: importedProfileSchema, readWith: z.string() }),
  async run({ resume, wording }, { step, signal }) {
    await step(IMPORT_PROFILE_STEPS[0]);
    const [provider, options] = await Promise.all([getAiProvider(), loadTaskOptions()]);
    await step(IMPORT_PROFILE_STEPS[1]);
    const { data, promptVersion } = await extractProfile(provider, { resume }, { ...options, signal });
    await step(IMPORT_PROFILE_STEPS[2]);
    return { profile: await withExtras(provider, { ...data, wording }, { ...options, signal }), readWith: promptVersion };
  },
});

/**
 * What the reading adds on top of the resume's own words (jobauto fork): the spelling fixes, when the user asked
 * for them, and suggested sub-headings for roles whose points have none. Neither changes `bullets`: both wait for
 * the user in the review. A pass that fails is left out, since the profile is complete without it.
 */
async function withExtras(provider: AIProvider, profile: ImportedProfile, options: TaskOptions): Promise<ImportedProfile> {
  const quietly = async <T>(work: () => Promise<T>): Promise<T | null> => {
    try {
      return await work();
    } catch (error) {
      if (options.signal?.aborted) throw error;
      return null;
    }
  };
  const result: ImportedProfile = { ...profile, experience: profile.experience.map((entry) => ({ ...entry })), projects: profile.projects.map((entry) => ({ ...entry })), leftOut: [...profile.leftOut] };

  if (profile.wording === "fix-spelling") {
    // One request for everything: the summary first, then each role's and project's lines, each remembered by its place.
    const places: ({ kind: "summary" } | { kind: "experience" | "project"; entry: number; line: number })[] = [];
    const lines: string[] = [];
    const summary = (profile.basics.summary ?? "").replace(/\s*\n\s*/g, " ").trim();
    // A summary in paragraphs keeps them: it isn't sent, so a fix can't run them together.
    if (summary && !(profile.basics.summary ?? "").trim().includes("\n")) {
      places.push({ kind: "summary" });
      lines.push(summary);
    }
    const add = (kind: "experience" | "project", entries: { bullets: string }[]) =>
      entries.forEach((item, entry) =>
        item.bullets.split("\n").forEach((text, line) => {
          places.push({ kind, entry, line });
          lines.push(text);
        }),
      );
    add("experience", result.experience);
    add("project", result.projects);
    const answer = await quietly(() => fixSpelling(provider, { lines }, options));
    if (answer) {
      for (const fix of answer.data.fixes) {
        const place = places[fix.line];
        if (place.kind === "summary") result.summaryFix = fix.fixed;
        else (place.kind === "experience" ? result.experience : result.projects)[place.entry].fixes.push({ line: place.line, fixed: fix.fixed });
      }
      if (answer.data.rejected > 0) {
        result.leftOut.push(`Kept as written: ${answer.data.rejected} ${answer.data.rejected === 1 ? "correction" : "corrections"} that changed more than spelling`);
      }
    } else {
      result.leftOut.push("Spelling wasn't checked: the AI model didn't answer. Everything is as your file has it.");
    }
  }

  // Together, so a slow model costs one wait, not one per role.
  await Promise.all(
    result.experience.map(async (entry) => {
      const lines = entry.bullets.split("\n");
      if (lines.length < 4 || hasHeadings(lines)) return;
      const answer = await quietly(() => groupPoints(provider, { role: [entry.role, entry.company].filter(Boolean).join(", "), lines }, options));
      if (answer?.data) entry.groups = answer.data;
    }),
  );
  return result;
}

export type ImportProfileResult = z.infer<typeof importProfileJob.result>;

/**
 * Deletes a resume reading, or all of them, with the resume's text and what
 * was read from it; one still under way is stopped first.
 */
export async function discardProfileImports(id?: string): Promise<void> {
  const where = { type: importProfileJob.type, ...(id ? { id } : {}) };
  const unfinished = await prisma.job.findMany({ where: { ...where, status: { in: [JobStatus.QUEUED, JobStatus.RUNNING] } }, select: { id: true } });
  for (const job of unfinished) await cancelJob(job.id);
  await prisma.job.deleteMany({ where });
}

/**
 * Merges the profile read from a resume into a profile (E24-1), or replaces
 * that profile's entries. Nothing goes into the profile before this: the read
 * profile waits in its job, and is taken from there rather than from the
 * browser. Then the job is deleted, with the resume's text. Answers with what
 * was applied. `choices` are the user's from the review: the spelling fixes to leave out and the suggested
 * sub-headings to take; the text itself always comes from the reading.
 */
export async function applyProfileImportJob(jobId: string, profileId: string, mode: ImportMode, choices: ImportChoices = {}): Promise<ImportedProfile> {
  const job = await prisma.job.findUnique({ where: { id: jobId }, select: { type: true, status: true, result: true } });
  if (job?.type !== importProfileJob.type || job.status !== JobStatus.DONE) {
    throw new ActionError("That resume isn't read yet, or it's no longer there. Choose the file again.");
  }
  const profile = resolveImport(importProfileJob.result.parse(job.result).profile, choices);
  await applyImportedProfile(prisma, profileId, profile, mode);
  await prisma.job.deleteMany({ where: { id: jobId } });
  return profile;
}
