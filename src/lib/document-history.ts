import "server-only";

import { DocumentKind, VersionCause } from "@/generated/prisma/enums";
import { ActionError } from "@/lib/action";
import { trimmedSchema, unitsSchema, type Unit } from "@/lib/application-data";
import { PART_GONE } from "@/lib/document-edits";
import { copyStateOf, skillsOfIn, updateDocuments } from "@/lib/document-units";
import { copyAt, readVersionState, saveVersion } from "@/lib/document-versions";
import { restoreOwnCopy } from "@/lib/frozen-copy";
import { prisma } from "@/lib/prisma";
import { loadProfileSettings } from "@/lib/profiles";
import { sectionLayoutSchema } from "@/lib/resume-sections";

// A tailored document's history (E8-10, APP-13): its versions, one of them
// to look at, and bringing one back, from the History panel (Undo and "Go
// back to this", E30-11) and from the Claude connector
// (src/lib/connector/tools/documents.ts).
// src/lib/document-versions.ts saves them. A refusal is an ActionError,
// written for the user.

const VERSION_GONE = "That version no longer exists. Open the history again to see what's there.";

export type VersionLine = { id: string; cause: VersionCause; detail: string; createdAt: string };

/** A document's versions, newest first, without their units. */
export async function listDocumentVersions(applicationId: string, document: DocumentKind): Promise<VersionLine[]> {
  const versions = await prisma.documentVersion.findMany({
    where: { document: { applicationId, kind: document } },
    orderBy: { createdAt: "desc" },
    select: { id: true, cause: true, detail: true, createdAt: true },
  });
  return versions.map((version) => ({ ...version, createdAt: version.createdAt.toISOString() }));
}

/** One version's units, to look at before restoring it. */
export async function loadDocumentVersion(applicationId: string, versionId: string): Promise<{ document: DocumentKind; units: Unit[] }> {
  const version = await prisma.documentVersion.findFirst({
    where: { id: versionId, document: { applicationId } },
    select: { units: true, document: { select: { kind: true } } },
  });
  if (!version) throw new ActionError(VERSION_GONE);
  return { document: version.document.kind, units: unitsSchema.parse(version.units) };
}

/**
 * Brings back an earlier version and returns which document it's of: its
 * parts and their order, and since 1.16 what was left out of it, each
 * entry's skills, and the application's own copy of the profile as it was
 * then, with the header, the title lines and the parts only this resume has
 * (E36-9). The document as it is now is saved as a version first (unless
 * it's already the newest), so nothing is lost, and the restored state
 * becomes a version of its own. A version from before 1.16 brings back its
 * units, as it always did.
 */
export async function restoreDocumentVersion(applicationId: string, versionId: string): Promise<DocumentKind> {
  return (await bringBack(applicationId, versionId))!;
}

/**
 * Undo on the latest change, and "Go back to this" on an older one
 * (E30-11, AP2): brings back each version given, one per document, as a
 * new version. A document that already reads so is left as it is. Returns
 * the documents that changed.
 */
export async function goBackToVersions(applicationId: string, versionIds: readonly string[]): Promise<DocumentKind[]> {
  const changed: DocumentKind[] = [];
  for (const versionId of versionIds) {
    const kind = await bringBack(applicationId, versionId, { same: "skip" });
    if (kind) changed.push(kind);
  }
  if (changed.length === 0) throw new ActionError("That's how it is now already.");
  return changed;
}

/** restoreDocumentVersion(), or null when it's what's there now and `same` says to skip it. */
async function bringBack(applicationId: string, versionId: string, { same = "refuse" }: { same?: "refuse" | "skip" } = {}): Promise<DocumentKind | null> {
  const version = await prisma.documentVersion.findFirst({
    where: { id: versionId, document: { applicationId } },
    select: { units: true, state: true, createdAt: true, document: { select: { id: true, kind: true } } },
  });
  if (!version) throw new ActionError(VERSION_GONE);
  const { kind } = version.document;
  const units = unitsSchema.parse(version.units);
  const state = readVersionState(version.state);
  const alike = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

  let skipped = false;
  await updateDocuments(
    applicationId,
    async (documents, tx, extras) => {
      const current = documents[kind];
      if (!current) throw new ActionError(PART_GONE);
      const application = await tx.application.findUniqueOrThrow({ where: { id: applicationId }, select: { frozen: true, sections: true, profileId: true } });
      const leftOutNow = extras.trimmed[kind] ?? null;

      // What was left out then; a version that doesn't say takes back what it holds again.
      const savedTrimmed = state && state.trimmed !== undefined ? trimmedSchema.safeParse(state.trimmed ?? []) : null;
      const leftOut = savedTrimmed?.success
        ? savedTrimmed.data
        : (leftOutNow ?? []).filter((cut) =>
            cut.kind === "unit" ? !units.some((unit) => unit.id === cut.unit.id) : !cut.lines.every((line) => units.find((unit) => unit.id === cut.unitId)?.text.includes(line)),
          );
      // The copy of the profile and the entries' skills are the resume's.
      const versions = kind === DocumentKind.RESUME ? await tx.documentVersion.findMany({ where: { documentId: version.document.id }, orderBy: { createdAt: "asc" }, select: { id: true, state: true } }) : [];
      const copy = copyAt(versions, versionId);
      const skills = kind === DocumentKind.RESUME && state?.skillsOf !== undefined ? state.skillsOf : undefined;
      const [copyNow, skillsNow] = [copyStateOf(application.frozen), skillsOfIn(application.sections)];

      if (alike(current, units) && alike(leftOutNow ?? [], leftOut) && (copy === undefined || alike(copyNow, copy)) && (skills === undefined || alike(skillsNow, skills))) {
        if (same === "skip") {
          skipped = true;
          return;
        }
        throw new ActionError("That's the version you have now.");
      }
      const newest = await tx.documentVersion.findFirst({ where: { documentId: version.document.id }, orderBy: { createdAt: "desc" }, select: { units: true, state: true } });
      const newestState = readVersionState(newest?.state);
      if (!newest || !alike(unitsSchema.parse(newest.units), current) || (newestState?.trimmed !== undefined && !alike(newestState.trimmed ?? [], leftOutNow ?? []))) {
        await saveVersion(tx, version.document.id, current, { cause: VersionCause.BEFORE_RESTORE }, { trimmed: leftOutNow, ...(kind === DocumentKind.RESUME ? { skillsOf: skillsNow } : {}) });
      }

      documents[kind] = units;
      extras.trimmed[kind] = leftOut.length > 0 ? leftOut : null;
      if (copy && !alike(copyNow, copy)) await restoreOwnCopy(applicationId, copy, tx);
      if (skills !== undefined && !alike(skillsNow, skills)) {
        const stored = sectionLayoutSchema.safeParse(application.sections);
        const own = stored.success ? stored.data : null;
        const layout = own ?? (await loadProfileSettings(application.profileId, tx)).resumeSections;
        const rest = Object.fromEntries(Object.entries(layout).filter(([key]) => key !== "skillsOf"));
        // A resume that followed the base resume's sections and has no choice to keep follows them still.
        if (own || skills) await tx.application.update({ where: { id: applicationId }, data: { sections: { ...rest, ...(skills ? { skillsOf: skills } : {}) } } });
      }
    },
    { version: () => (skipped ? null : { cause: VersionCause.RESTORED, detail: version.createdAt.toISOString(), of: kind }) },
  );
  if (skipped) return null;
  return kind;
}
