import "server-only";

import { DocumentKind, VersionCause } from "@/generated/prisma/enums";
import { ActionError } from "@/lib/action";
import { SIGN_OFF_UNIT, type Trimmed } from "@/lib/application-data";
import { updateDocuments } from "@/lib/document-units";
import type { VersionNote } from "@/lib/document-versions";
import { readFrozenCopy, senderFromProfile } from "@/lib/frozen-copy";
import { FRAME_LABELS, isFrameUnit, isParagraph, leftOutOf, PROFILE_FRAME_UNITS, withFrame, withoutClosingComma } from "@/lib/letter-frame";
import { prisma } from "@/lib/prisma";
import { cleanUnitText, unitName } from "@/lib/unit-text";

// Changes to a tailored document's units that need no AI: an edit by hand
// (E8-3) and leaving a part of the resume or the letter out or putting it
// back (E10-10, #217, E36-8). The application's page
// (src/app/(app)/applications/[id]/actions.ts) and the Claude connector
// (src/lib/connector/tools/documents.ts) both make them here. Each is a
// version of its document (E36-9), so it can be taken back. A refusal is an
// ActionError, written for the user.

export const PART_GONE = "That part of the document no longer exists. Reload the page to see what's there now.";

/** A change by hand, as a version says it (E36-9). `of` makes one even when the units are as they were. */
export const byHand = (detail: string, of?: DocumentKind): VersionNote => ({ cause: VersionCause.BY_HAND, detail, ...(of ? { of } : {}) });

/** The documents a part can be left out of: the resume, or the cover letter (E36-8). */
export type LeaveOutDocument = typeof DocumentKind.RESUME | typeof DocumentKind.COVER_LETTER;

/**
 * Saves a unit edited by hand (APP-6) and returns its text as saved.
 * `expected` is the text the editor started from: if the unit changed since
 * (an AI rewrite that finished meanwhile), nothing is saved, so neither
 * version is lost unseen. The text is the user's own, so the fact guard's
 * hints go, unless it was written in Claude (#221) and comes with its own.
 */
export async function saveUnitText({
  applicationId,
  document,
  unitId,
  text,
  expected,
  unverified,
}: {
  applicationId: string;
  document: DocumentKind;
  unitId: string;
  text: string;
  expected: string;
  /** What the fact guard couldn't back in a text written in Claude. */
  unverified?: string[];
}): Promise<string> {
  const clean = cleanUnitText(unitId, text);
  // The email's recipient may be left empty, for the mail app to fill in.
  if (!clean && !(document === DocumentKind.EMAIL && unitId === "to")) {
    throw new ActionError("Write something first, or cancel to keep it as it was.");
  }
  // The letter's sender and signature are drawn from the profile (jobauto fork): an edit here would never show.
  if (document === DocumentKind.COVER_LETTER && PROFILE_FRAME_UNITS.has(unitId)) {
    const application = await prisma.application.findUnique({ where: { id: applicationId }, select: { frozen: true } });
    if (application && senderFromProfile(readFrozenCopy(application.frozen))) {
      throw new ActionError("The sender and the name under the letter come from your profile. Change them there, and every draft follows.");
    }
  }

  let said = "";
  await updateDocuments(
    applicationId,
    async (documents) => {
      const units = documents[document];
      const unit = units?.find((entry) => entry.id === unitId);
      said = `Edited the ${unitName(unit ?? { id: unitId, label: isFrameUnit(unitId) ? FRAME_LABELS[unitId] : "" })}`;
      // A letter written before E8-11 shows its frame without storing it: the first edit stores that part.
      if (!unit && units && document === DocumentKind.COVER_LETTER && isFrameUnit(unitId)) {
        documents[document] = withFrame(units, { [unitId]: clean });
        return;
      }
      if (!unit) throw new ActionError(PART_GONE);
      // A German draft's sign-off is shown without the comma it may have stored (draftLetterUnits, jobauto fork).
      const asShown = document === DocumentKind.COVER_LETTER && unitId === SIGN_OFF_UNIT && withoutClosingComma(unit.text) === withoutClosingComma(expected);
      if (unit.text !== expected && !asShown) {
        throw new ActionError("This part changed while you were editing it. Copy your text, cancel, and edit the new version.");
      }
      unit.text = clean;
      if (unverified?.length) unit.unverified = unverified;
      else delete unit.unverified;
    },
    // An edit by hand is a version like any other change (E36-9), so it can be taken back.
    { version: () => byHand(said) },
  );
  return clean;
}

/**
 * "Leave out" (#217): takes a part off the tailored resume, or off the cover
 * letter (E36-8), where any part can be left out, the date, the recipient and
 * the greeting included. It's listed with what the page limit left out, so
 * "Put back" brings it back to its place. `shown` is, for a part an older
 * letter only shows (E8-11) or a draft draws from the profile, its text on
 * screen, kept for Put back. Returns where it is in that list, for Undo.
 */
export async function leaveOut(applicationId: string, unitId: string, { document = DocumentKind.RESUME, shown }: { document?: LeaveOutDocument; shown?: string } = {}): Promise<number> {
  let said = "";
  return updateDocuments(
    applicationId,
    async (documents, _tx, extras) => {
      const units = documents[document];
      if (!units) throw new ActionError(PART_GONE);
      const earlier = extras.trimmed[document] ?? [];
      const at = units.findIndex((unit) => unit.id === unitId);
      let cut: Trimmed[number];
      if (at >= 0) {
        // A letter's paragraph goes back by its place among the paragraphs, whatever else is left out or put back meanwhile.
        const place = document === DocumentKind.COVER_LETTER && isParagraph(units[at]) ? units.filter(isParagraph).indexOf(units[at]) : at;
        const [unit] = units.splice(at, 1);
        cut = { kind: "unit", unit, index: place, byHand: true };
      } else {
        // A part of the letter's frame it doesn't store: left out all the same, with what it showed.
        const framed = document === DocumentKind.COVER_LETTER && (isFrameUnit(unitId) || unitId === SIGN_OFF_UNIT);
        if (!framed || leftOutOf(earlier).includes(unitId)) throw new ActionError(PART_GONE);
        cut = { kind: "unit", unit: { id: unitId, label: isFrameUnit(unitId) ? FRAME_LABELS[unitId] : "Sign-off", text: shown ?? "" }, index: 0, byHand: true };
      }
      said = `Left out the ${unitName(cut.unit)}`;
      // With the document itself, so a version has both (E36-9).
      extras.trimmed[document] = [...earlier, cut];
      return earlier.length;
    },
    { version: () => byHand(said, document) },
  );
}

/**
 * "Put back" (E10-10, #217): restores a part or bullets left out, by hand or
 * to fit the page limit, and returns what it put back. Putting back twice
 * changes nothing more.
 */
export async function putBack(applicationId: string, index: number, document: LeaveOutDocument = DocumentKind.RESUME): Promise<Trimmed[number]> {
  let said = "";
  return updateDocuments(
    applicationId,
    async (documents, _tx, extras) => {
      const units = documents[document];
      const trimmed = extras.trimmed[document] ?? [];
      const item = trimmed[index];
      if (!item) throw new ActionError(`That's already back. Reload the page to see the ${document === DocumentKind.RESUME ? "resume" : "letter"} as it is.`);
      if (!units) throw new ActionError(PART_GONE);
      if (item.kind === "unit") {
        said = `Put back the ${unitName(item.unit)}`;
        if (!units.some((unit) => unit.id === item.unit.id)) {
          if (document === DocumentKind.COVER_LETTER) {
            // A part of the letter's frame goes back to its place in the letter; a paragraph to its place among the paragraphs.
            const paragraphs = units.filter(isParagraph);
            if (isParagraph(item.unit)) paragraphs.splice(Math.min(item.index, paragraphs.length), 0, item.unit);
            documents[document] = withFrame([...units.filter((unit) => !isParagraph(unit)), ...(isParagraph(item.unit) ? [] : [item.unit]), ...paragraphs], {});
          } else units.splice(Math.min(item.index, units.length), 0, item.unit);
        }
      } else {
        const unit = units.find((entry) => entry.id === item.unitId);
        if (!unit) throw new ActionError(PART_GONE);
        said = `Put back ${item.lines.length === 1 ? "a bullet" : `${item.lines.length} bullets`} in the ${unitName(unit)}`;
        const lines = unit.text.split("\n");
        unit.text = [...lines, ...item.lines.filter((line) => !lines.includes(line))].filter(Boolean).join("\n");
      }
      extras.trimmed[document] = trimmed.filter((_, position) => position !== index);
      return item;
    },
    { version: () => byHand(said, document) },
  );
}
