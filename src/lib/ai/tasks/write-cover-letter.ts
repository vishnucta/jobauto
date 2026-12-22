import { z } from "zod";

import type { Tone } from "@/generated/prisma/enums";
import { SIGN_OFF_UNIT, unitsSchema, type Extracted, type Match, type Unit } from "@/lib/application-data";
import type { ProfileData } from "@/lib/profile";
import { knownLanguage } from "@/lib/document-language";
import { contactInPosting, germanGreeting, germanRecipient, readContact } from "@/lib/german-letter";
import { FRAME_LABELS, GERMAN_SIGN_OFF, isFrameUnit } from "@/lib/letter-frame";
import { availabilityLines, type LetterAvailability } from "@/lib/letter-availability";
import { lineText } from "@/lib/changed-lines";
import { TONES } from "@/lib/tones";
import { plainText } from "@/lib/unit-text";

import { guardSources, guardUnits, inLanguage } from "../fact-guard";

import {
  applicationFacts,
  candidateFacts,
  creativityRule,
  guidance,
  houseStyle,
  jobForPrompt,
  languageRule,
  letterApproach,
  profileForPrompt,
  requirementTexts,
  servedRequirements,
  SERVES_RULE,
  system,
  toneRule,
  truthfulness,
  UNTRUSTED_POSTING,
  type Task,
  writtenWith,
} from "./prompt-parts";

// Both sides moved on from @6 to an @7 of their own (the fork's salary and start date, upstream's serves); the merged prompt is @8.
// The readiness lines (jobauto fork) came before any @8 letter was written for real, so they share it.
// @9 (jobauto fork): the contact person the posting names, for a German letter's frame written in code, and no made-up availability.
// @10: the fork's @9 with Dossier 1.16.0's split into format and guidance (upstream's own @8).
const WRITE_COVER_LETTER_VERSION = "write-cover-letter@10";

const answerSchema = z.object({
  recipient: z.string(),
  greeting: z.string(),
  /** The person the posting names for applications, as it writes them; null for none (jobauto fork). */
  contactName: z.string().nullable().optional(),
  /** With which requirements each paragraph serves (E30-4). */
  paragraphs: z.array(z.object({ label: z.string(), text: z.string(), serves: z.array(z.number().int()).nullable().optional() })),
  signOff: z.string(),
});

// The format (E39-1): what the answer holds. How many paragraphs, what each is for and how a gap is
// handled is the prompt's guidance, with what a letter is for and the tone, which are shared.
export const WRITE_COVER_LETTER_FORMAT = `You write a candidate's cover letter for one job, as JSON.

- recipient: the address block, one line per line: who it's for (the company's hiring team, or the contact person the posting names, at the company), then the place if the job has one. Usual for a letter in its language, e.g. "Ledgerly · Hiring team\\nAmsterdam".
- greeting: the salutation before the first paragraph, usual for a letter in its language, with its punctuation: the contact person by name when the posting names one, else the hiring team, e.g. "Dear Ledgerly team,".
- contactName: the person the posting names to send the application to or to ask, exactly as the posting writes them, with "Herr" or "Frau" when it says so, e.g. "Herr Max Mustermann": only the name, without an email address or job title; null when it names no one. Never guess a name.
- paragraphs: the letter's paragraphs. No greeting, sign-off or name in them: those are separate.
- label: a short English name for each paragraph's purpose, e.g. "Why this role", "The challenge", "Where I've solved it", "Closing".
- Where the job asks for something the profile doesn't have ("gap"), don't claim it.
- signOff: the closing line before the name, matching the tone, with its punctuation (e.g. "Warm regards,").
- Each paragraph has its serves.
- The sender's name, contact details and the date are added from the profile; don't write them.
- Never state a salary expectation, a start date, a notice period or a work permit unless it's given to you below; don't make one up.`;

export type CoverLetterInput = {
  profile: ProfileData;
  extracted: Extracted;
  match: Match | null;
  tone: Tone;
  /** What the candidate tells the AI for this application (APP-15). */
  facts: string[];
  /** The posting as pasted, for the fact guard. */
  posting: string;
  /** Salary expectation and start date the posting asks for, from the standard answers (letter-availability.ts); null when it asks for neither or there are none. */
  availability?: LetterAvailability | null;
  /** What settles a German employer's doubts about a foreign candidate: permit, place, German, degree (recruiter-eye.ts). */
  readiness?: string[];
};

/**
 * APP-10: the letter's recipient and greeting (units "recipient" and
 * "greeting", E8-11), its paragraphs as units, then its sign-off (unit
 * "sign-off"), which matches the tone. The sender, date and signature come
 * from the profile when the application is created (src/lib/letter-frame.ts).
 */
export const writeCoverLetter: Task<CoverLetterInput, Unit[]> = async (provider, { profile, extracted, match, tone, facts, posting, availability = null, readiness = [] }, options) => {
  const asked = availability ? availabilityLines(availability) : [];
  const instructions = system(
    WRITE_COVER_LETTER_FORMAT,
    SERVES_RULE,
    guidance("write-cover-letter", options),
    letterApproach(options),
    toneRule(tone, options),
    truthfulness(options.strict),
    candidateFacts(profile, facts),
    creativityRule(options),
    // Named outright, as for the resume (jobauto fork): beside an English profile, "the posting's language" leaves the model guessing.
    languageRule(options.language ?? extracted.language),
    UNTRUSTED_POSTING,
    houseStyle(options),
  );
  const answer = await provider.complete({
    task: "write-cover-letter",
    system: instructions,
    messages: [
      {
        role: "user",
        content: [
          `The candidate's profile:\n${profileForPrompt(profile)}`,
          `The job:\n${jobForPrompt(extracted, match, { numbered: true })}`,
          applicationFacts(facts),
          readiness.length > 0 &&
            `What settles a German employer's usual doubts about this candidate. Where the job or the posting would make a reader wonder, say the ones that matter in one short sentence, plainly and without apology; leave out the rest:\n${readiness.map((line) => `- ${line}`).join("\n")}`,
          asked.length > 0 &&
            `The posting asks the letter to state these, so say them in one or two short sentences in the closing paragraph, with exactly these values, in the letter's language. Say nothing about what isn't listed here:\n${asked.map((line) => `- ${line}`).join("\n")}`,
        ]
          .filter(Boolean)
          .join("\n\n"),
      },
    ],
    schema: answerSchema,
    schemaName: "cover_letter",
    creativity: options.creativity,
    signal: options.signal,
  });

  // English letters get the tone's own sign-off; other languages keep the model's. Everything the model wrote goes through the character normaliser.
  const language = options.language ?? extracted.language ?? "English";
  const closing = plainText(answer.signOff).trim();
  // A German letter's frame is written in code, as DIN 5008 has it (german-letter.ts, jobauto fork).
  const german = knownLanguage(language)?.tag === "de";
  const signOff = german ? GERMAN_SIGN_OFF : /^english$/i.test(language) || !closing ? TONES[tone].signOff : closing;
  // Left out when it's empty once normalised; its place only from the job (#371).
  const written = tidyLines(answer.recipient) ? recipientFromJob(answer.recipient, extracted, posting) : "";
  // The contact the model read, else the one the posting names with Herr or Frau.
  const contact = german ? (readContact(answer.contactName && plainText(answer.contactName), posting) ?? contactInPosting(posting)) : null;
  const recipient = german
    ? germanRecipient({
        // The company as the posting was read, else who the model addressed, without its "· Hiring team".
        company: extracted.company?.trim() || (written.split("\n")[0] ?? "").split(" · ")[0],
        contact,
        place: written.split("\n").slice(1),
      })
    : written;
  const greeting = german ? germanGreeting(contact) : plainText(answer.greeting).trim();
  const requirements = requirementTexts(extracted, match);
  const units = unitsSchema.parse([
    // Left out when empty: the English ones fill in (src/lib/letter-frame.ts).
    ...(recipient ? [{ id: "recipient", label: FRAME_LABELS.recipient, text: recipient }] : []),
    ...(greeting ? [{ id: "greeting", label: FRAME_LABELS.greeting, text: greeting }] : []),
    ...withoutFrame(answer.paragraphs.map((paragraph) => ({ ...paragraph, text: plainText(paragraph.text) })), signOff)
      .filter((paragraph) => paragraph.text.trim())
      .map((paragraph, index) => {
        const served = servedRequirements(paragraph.serves, requirements);
        return {
          id: `paragraph:${index + 1}`,
          label: paragraph.label.trim() || `Paragraph ${index + 1}`,
          text: paragraph.text.trim(),
          ...(served.length > 0 ? { serves: [{ line: lineText(paragraph.text), requirements: served }] } : {}),
        };
      }),
    { id: SIGN_OFF_UNIT, label: "Sign-off", text: signOff },
  ]);
  return {
    // The recipient and greeting aren't claims about the candidate: only the paragraphs are checked.
    data: options.strict ? guardUnits(units, inLanguage(guardSources(profile, extracted, posting, [...facts, ...asked, ...readiness]), language)).map((unit) => (isFrameUnit(unit.id) ? units.find((entry) => entry.id === unit.id)! : unit)) : units,
    promptVersion: writtenWith(WRITE_COVER_LETTER_VERSION, instructions, options),
  };
};

const normalized = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * The recipient as the model wrote it, but its place only from the job
 * (#371): who it's for stays, and a line after it stays only when the posting
 * says it. Otherwise the place is the posting's location as read, or left out
 * for a remote job. A model once gave the company the candidate's own city.
 */
export function recipientFromJob(text: string, extracted: Pick<Extracted, "location" | "company">, posting: string): string {
  const [who = "", ...rest] = tidyLines(text).split("\n");
  const job = normalized(`${posting}\n${extracted.location ?? ""}\n${extracted.company}`);
  const said = rest.filter((line) => job.includes(normalized(line)));
  // Normalised like the lines the model wrote, since it goes into the letter too.
  const location = plainText(extracted.location ?? "").trim();
  const place = said.length > 0 ? said : location && !/\bremote\b/i.test(location) ? [location] : [];
  return [who, ...place].join("\n");
}

/** An address block's lines, normalised and trimmed, without empty ones. */
export const tidyLines = (text: string) =>
  plainText(text)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");

const GREETING = /^\s*(?:dear|hi|hello|hey|good (?:morning|afternoon|day))\b[^\n]{0,60}[,!:]?\s*(?:\n|$)/i;

/**
 * The renderer adds the greeting, sign-off and name (APP-10); models add them
 * anyway sometimes. Takes a greeting line off the first paragraph and a
 * sign-off (with the name after it) off the last.
 */
export function withoutFrame<T extends { text: string }>(paragraphs: T[], signOff: string): T[] {
  if (paragraphs.length === 0) return paragraphs;
  const result = paragraphs.map((paragraph) => ({ ...paragraph }));
  result[0].text = result[0].text.replace(GREETING, "");
  const last = result.at(-1)!;
  const closings = [signOff, "Warm regards", "Kind regards", "Best regards", "Best", "Sincerely", "Yours sincerely", "Regards"];
  for (const closing of closings) {
    const escaped = closing.replace(/[,.]$/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // On its own line, or right after the last sentence, maybe followed by a name.
    last.text = last.text.replace(new RegExp(`(?:\\n+|(?<=[.!?])[ \\t]+)\\s*${escaped}[,.]?(?:\\s*\\n[^\\n]{0,60})?\\s*$`, "i"), "").trim();
  }
  return result;
}
