import "server-only";

import { McpServer, type RegisteredTool } from "@modelcontextprotocol/server";
import { z } from "zod";

import { ApplicationStatus, DocumentKind } from "@/generated/prisma/enums";
import { ActionError } from "@/lib/action";
import { approveCandidate } from "@/lib/agent/draft";
import { isAiUsable } from "@/lib/ai/config";
import { AiError } from "@/lib/ai/errors";
import { createTrackedApplication, moveAsSentOn } from "@/lib/application-create";
import { factorsFrom } from "@/lib/ai/tasks/score-posting";
import { unitsSchema } from "@/lib/application-data";
import { documentLabels } from "@/lib/document-labels";
import { profileOfApplication, readFrozenCopy } from "@/lib/frozen-copy";
import { partOfUnit, titleLineOf, type TitleLine } from "@/lib/own-edits";
import type { ProfileData } from "@/lib/profile";
import { titleLineText } from "@/lib/profile-update";
import { fitFromAnswers } from "@/lib/fit";
import { GoogleError } from "@/lib/google/errors";
import { countryCodeFor, countryName } from "@/lib/job-search/countries";
import { JobSearchError } from "@/lib/job-search/errors";
import {
  DEFAULT_FILTERS,
  DEFAULT_RADIUS_KM,
  DISMISS_REASON_MAX,
  EXPERIENCE_LEVELS,
  experienceAskedFor,
  FOUND_BY_AGENT,
  PAY_MIN_MOST,
  payAskedLabel,
  POSTED_WITHIN,
  postingText,
  RADII_KM,
  type ExperienceLevel,
  type FoundPosting,
  type PostedWithin,
  type SearchQuery,
} from "@/lib/job-search/search";
import { startJob } from "@/lib/jobs/runner";
import { logServerError } from "@/lib/log";
import { fitEstimateOf } from "@/lib/fit-estimate";
import { coverageOf, fitWords } from "@/lib/posting-coverage";
import { saveScore } from "@/lib/posting-scores";
import { listLibrary, postingsOfSearch } from "@/lib/library";
import { sameLinkApplication } from "@/lib/posting-application";
import { loadSearch, runSearch, showMoreFor } from "@/lib/posting-searches";
import { dismissPosting, foundFromPosting, savePosting, storePosting } from "@/lib/postings";
import { postingApplication, startPreparing } from "@/lib/jobs/prepare-application";
import { prepareOnStatus } from "@/lib/jobs/prepare-call";
import { prisma } from "@/lib/prisma";
import { loadProfile } from "@/lib/profile-data";
import { levelsProblem, profileNamed } from "@/lib/profiles";
import { LOCATION_FITS, SENIORITY_FITS } from "@/lib/scoring/factors";
import { MAX_LINES } from "@/lib/scoring/posting-lines";
import { EDUCATION_LEVELS, EXTRA_LEVELS, LOCATION_OPTIONS, REQUIREMENT_KINDS, SENIORITY_OPTIONS, WORK_LEVELS } from "@/lib/scoring/questions";
import { statusInfo } from "@/lib/status";
import { applyStatusChange } from "@/lib/status-changes";
import { lastKnownTimeZone } from "@/lib/time-zone";
import { appVersion } from "@/lib/version";

import { connectorDraftJob } from "./draft";
import { readPastedPosting } from "./handoff";
import {
  documentText,
  failure,
  hasMore,
  herGerman,
  portalProblems,
  portalsAnswered,
  postingLine,
  postingSource,
  profileInput,
  resolvePosting,
  started,
  text,
  withPlainHeadings,
  type PostingSource,
  type ToolContext,
} from "./kit";
import { registerAgentTools } from "./tools/agent";
import { registerApplicationTools } from "./tools/applications";
import { registerApplyTools } from "./tools/apply";
import { registerDocumentTools } from "./tools/documents";
import { registerInboxTools } from "./tools/inbox";
import { messageDraftView, offerView, registerInterviewTools, roundsView } from "./tools/interviews";
import { registerPostingTools } from "./tools/postings";
import { registerProfileTools } from "./tools/profile";
import { registerRecruiterTools } from "./tools/recruiters";
import { registerCareersTools } from "./tools/careers";
import { registerPrepTools } from "./tools/prep";
import { registerSettingsTools } from "./tools/settings";
import { registerTaskTools } from "./tools/tasks";
import { registerTodayTools } from "./tools/today";
import {
  reviseWrittenApplication,
  saveWrittenApplication,
  WRITTEN_IN_CLAUDE,
  writtenDetailsSchema,
  writtenLetterSchema,
  writtenMatchSchema,
  writtenResumeSchema,
} from "./write";

// The Claude connector's tools (#221, src/app/api/mcp), adapted from Anirudh
// Sharma's fork of Dossier: search for jobs, read the profile and the
// applications, save applications and fit scores, and move applications
// along. The jobauto fork adds a group of tools per screen (./tools/*), so
// Claude can do what the screens do. Tools that send, delete or archive say
// so in their description and carry destructiveHint, for the user to allow
// one by one. No tool reads or saves a secret, deletes everything, imports
// over the data or turns the connector off. Contact details, references'
// email and phone, and a letter's sender and signature stay out of what
// Claude reads; private notes only through list_notes, when the user asks.

const POSTED = POSTED_WITHIN.map((option) => option.value) as [PostedWithin, ...PostedWithin[]];
const LEVELS = EXPERIENCE_LEVELS.map((option) => option.value) as [ExperienceLevel, ...ExperienceLevel[]];

/** Failures whose messages are written for the user, so Claude may pass them on as they are. */
const FOR_THE_USER = [ActionError, AiError, GoogleError, JobSearchError];

/** "product designer in Berlin (remote only, entry level)": what search_jobs searched. */
function searchedLine(query: SearchQuery, country: string): string {
  const level = EXPERIENCE_LEVELS.find((option) => option.value === experienceAskedFor(query));
  const pay = payAskedLabel(query);
  const notes = [query.remoteOnly ? "remote only" : "", level ? level.label.toLowerCase() : "", pay ? `${pay.charAt(0).toLowerCase()}${pay.slice(1)}` : ""].filter(Boolean);
  return `${query.keywords} in ${query.place || country}${notes.length > 0 ? ` (${notes.join(", ")})` : ""}`;
}

/**
 * Makes every tool registered on `server` answer an unexpected error with a
 * plain message, logged on the server: the SDK would otherwise hand Claude
 * the raw message, which can hold database details.
 */
function guardTools(server: McpServer): McpServer {
  type Handler = (...args: unknown[]) => unknown;
  const register = server.registerTool.bind(server) as (name: string, config: unknown, handler: Handler) => unknown;
  (server as { registerTool: unknown }).registerTool = (name: string, config: unknown, handler: Handler) =>
    register(name, config, async (...args: unknown[]) => {
      try {
        return await handler(...args);
      } catch (error) {
        if (FOR_THE_USER.some((kind) => error instanceof kind)) return failure((error as Error).message);
        logServerError(`Claude connector: ${name}`, error);
        return failure("Dossier couldn't do that just now. Try again in a moment, or do it in the app.");
      }
    });
  return server;
}

/**
 * The server as the fork's groups of tools get it (./tools/*): they register
 * on it themselves, so each tool they add is kept in `tools` too, for a
 * read-only personal token to lose the ones that write (E38-5).
 */
function collecting(server: McpServer, tools: RegisteredTool[]): ToolContext["server"] {
  const register = server.registerTool.bind(server) as (...args: unknown[]) => RegisteredTool;
  const registerTool = (...args: unknown[]) => {
    const tool = register(...args);
    tools.push(tool);
    return tool;
  };
  return { registerTool: registerTool as McpServer["registerTool"] };
}

/**
 * A tailored resume as text, as it is now (E36-12): the name and headline it
 * shows, then each part with its id, its title line as this resume has it,
 * and its text. A part only this resume has says so. Contact details, links
 * and credential IDs are left out.
 */
function resumeText(units: unknown, profile: ProfileData, added: readonly string[], language: string): string {
  const parsed = unitsSchema.safeParse(units);
  if (!parsed.success) return "";
  const labels = documentLabels(language);
  const header = [`# ${profile.basics.name.trim()}`, profile.basics.headline.trim()].filter((line) => line.replace("#", "").trim()).join("\n");
  const parts = parsed.data.map((unit) => {
    const line = titleLineOf(profile, unit.id);
    // A publication's or a line's title line is its link alone.
    const title = line && line.kind !== "publication" && line.kind !== "custom-line" ? titleLineText({ ...line, ...("link" in line ? { link: "" } : {}), ...("credentialId" in line ? { credentialId: "" } : {}) } as TitleLine, labels) : "";
    const own = added.includes(partOfUnit(unit.id)) ? " (added on this resume: the profile doesn't have it)" : "";
    // A role's own sub-headings read as plain lines, as in every document Claude reads (jobauto fork).
    return [`## ${unit.label || unit.id} [${unit.id}]${own}`, title, withPlainHeadings(unit.text)].filter(Boolean).join("\n");
  });
  return [header, ...parts].filter(Boolean).join("\n\n");
}

/** A posting mark_postings saves or dismisses (E38-3), by its id or its number in a search; it isn't fetched. */
async function markedPosting(ref: { posting_id?: string; search_id?: string; number?: number }): Promise<{ posting: FoundPosting } | { error: string }> {
  if (ref.posting_id) {
    const row = await prisma.posting.findUnique({ where: { id: ref.posting_id } });
    return row ? { posting: foundFromPosting(row) } : { error: "That posting is no longer in Dossier." };
  }
  if (ref.search_id && ref.number) {
    const found = (await postingsOfSearch(ref.search_id))[ref.number - 1];
    return found ? { posting: found } : { error: "There's no such posting in that search. Use a number from search_jobs." };
  }
  return { error: "Give its posting_id, or search_id and number." };
}

/** Where an application stands when track_application adds it (E38-2): not sent yet, or any later status. */
const TRACK_STANDS = ["not_sent", "sent", "screening", "interview", "offer", "accepted", "rejected", "declined"] as const;

/**
 * The posting an application only tracked is kept with (E38-2): what there is of it, text or not, and the Positions
 * posting it links to. Nothing is fetched or read: it isn't written from.
 */
async function trackedPosting(source: PostingSource): Promise<{ text: string; url: string; postingId: string | null; title?: string; company?: string } | { error: string }> {
  if (source.posting_id) {
    const row = await prisma.posting.findUnique({ where: { id: source.posting_id } });
    if (!row) return { error: "That posting is no longer in Dossier. Open it again from Positions." };
    const found = foundFromPosting(row);
    return { text: found.description.trim() ? postingText(found) : "", url: found.url, postingId: row.id, title: found.title, company: found.company };
  }
  if (source.search_id) {
    const found = source.number ? (await postingsOfSearch(source.search_id))[source.number - 1] : undefined;
    if (!found) return { error: "There's no such posting in that search. Use a number from search_jobs." };
    return { text: found.description.trim() ? postingText(found) : "", url: found.url, postingId: (await storePosting(found)).id, title: found.title, company: found.company };
  }
  if (source.paste_id) {
    const pasted = await readPastedPosting(source.paste_id);
    if (!pasted) return { error: "That pasted posting is no longer kept. Give its link as posting_url, or its text as posting_text." };
    return { text: pasted.text, url: pasted.url, postingId: null };
  }
  return { text: source.posting_text?.trim() ?? "", url: source.posting_url ?? "", postingId: null };
}

// save_job_scores takes the answers Dossier's scoring models give (E25-1), so
// a score written in Claude chat counts requirements like any other.
const scale = (levels: readonly { means: string }[]) => levels.map((level, index) => `${index}: ${level.means}`).join(" ");
const choices = (options: Record<string, { means: string }>) =>
  Object.entries(options)
    .map(([value, { means }]) => `"${value}": ${means}`)
    .join(" ");
const reason = z.string().max(300).describe("One short sentence to the user (\"You…\"), pointing at the posting and the profile");
const levelAnswer = (levels: readonly { means: string }[]) => z.object({ level: z.number().int().min(0).max(levels.length - 1).describe(scale(levels)), reason });
const answersSchema = z.object({
  requirements: z
    .array(
      z.object({
        text: z.string().trim().min(1).max(300).describe("One thing the posting asks of applicants, copied word for word from the posting"),
        must_have: z.boolean().describe(`true for ${REQUIREMENT_KINDS.must.means} false for ${REQUIREMENT_KINDS.nice.means}`),
        covered: z.boolean().describe("Whether the profile shows it, anywhere in it, directly or clearly, never a stretch"),
        evidence: z.string().max(120).optional().describe("When covered: the part of the profile that shows it, in a few words, such as \"Senior Designer at Acme\" or \"Figma (skill)\""),
        skill: z.string().max(60).optional().describe("The one skill, tool or language it's about, as the user would list it, such as \"Kubernetes\"; left out when it's about something else, such as years or a degree"),
      }),
    )
    .max(MAX_LINES)
    .describe("Each requirement once. Leave out what isn't asked of applicants, such as the company, the team, the job's tasks, benefits, pay or how to apply."),
  work: levelAnswer(WORK_LEVELS).describe("How close the profile's paid work is to the job's day-to-day work"),
  extra: levelAnswer(EXTRA_LEVELS).describe("How much the profile's projects, volunteering, certifications, publications and other activities support it for the job"),
  education: levelAnswer(EDUCATION_LEVELS).describe("How well the profile's education meets what the posting asks for"),
  seniority: z.object({ fit: z.enum(SENIORITY_FITS).describe(choices(SENIORITY_OPTIONS)), reason }).describe("The job's level against jobsItsFor from get_profile"),
  location: z.object({ fit: z.enum(LOCATION_FITS).describe(choices(LOCATION_OPTIONS)), reason }).describe("Whether the user can work where and how the job is, by whereItWantsToWork from get_profile"),
  thin: z.boolean().default(false).describe("true when the posting is too short or too vague to tell what it requires of applicants"),
});

/**
 * Dossier as an MCP server, for one request; `origin` is the address links in
 * answers point to, `clientName` the name the client signed in with. A
 * read-only personal token (E38-5) gets only the tools that read: the others
 * are neither listed nor called.
 */
export function createDossierServer(origin: string, { clientName = "", readOnly = false }: { clientName?: string; readOnly?: boolean } = {}): McpServer {
  const linkTo = (path: string) => `${origin}${path}`;
  const tools: RegisteredTool[] = [];
  const server = guardTools(
    new McpServer(
      { name: "dossier", title: "Dossier", version: appVersion },
      {
        instructions:
          "Dossier is the user's own job search app: their profiles (one per kind of job they look for), tailored resumes and cover letters, and every application tracked from Draft to Offer. " +
          "Its tools do what its screens do. Tools that read or write a profile take its name as profile (get_profile lists them); without one they use the first. " +
          "When the user asks what to do next, get_today answers as the dashboard does: its Do today list (Today's three and Needs you), the weekly target and what's left of Start here. " +
          "Find jobs with search_jobs (in the profile's city and country unless the user says otherwise) and more_jobs: they ask every portal switched on in Settings and keep what they find in Positions; " +
          "keep its keywords short, as a portal treats every word as a requirement: get_search_words suggests them from the profile; " +
          "jobs you find yourself on the web go into Positions with add_found_jobs, marked as found by an AI client; score postings yourself and save the scores with save_job_scores, " +
          "or have Dossier's AI score them with score_with_dossier; keep or drop postings with update_postings, or with mark_postings when a dismissal should say why; " +
          "list_agent_candidates reads what the job agent found, as Positions keeps it. " +
          "To draft an application, write it yourself: call get_profile and get_posting, write a tailored resume and cover letter from facts in the profile only " +
          "(never invent experience, employers, numbers or degrees; say what's missing instead) and the way howToWrite in get_profile's answer says, which is how the user wants them written, " +
          "show the user a short summary, then save it with save_application; " +
          "change a saved Draft with update_application rather than saving it again. " +
          "Or let Dossier's AI draft it with draft_application, which prepares a posting from Positions as Prepare it for me does: one application per posting. Review and change documents with get_document and edit_document, rewrite them with rewrite_document, and get PDFs with export_pdf. " +
          "track_application adds an application to keep track of without documents, such as one the user sent on their own. " +
          "Recruiters are the agencies and recruiters on Find work → Recruiters: list_recruiters, add_recruiter, update_recruiter, set_recruiter_status, snooze_recruiter and remove_recruiter keep track of them, " +
          "and draft_recruiter_message drafts the message to write; Dossier sends nothing, so record that the user wrote or heard back only when they say so. " +
          "check_resume says whether a resume's PDF reads correctly for an applicant tracking system, names the posting's requirements, and has clean text. " +
          "Rehearse a first call with get_call_prep for an application, or get_practice_prep before there is one; get_salary_guide fills the salary line. " +
          "Change the profile only with what the user told you or confirmed. " +
          "Work that takes a while answers with a task_id: follow it with check_task. " +
          "start_apply fills in the employer's application form in a browser window on the computer Dossier runs on, or in the laptop's Chrome set up for it; the user checks it and presses Send there, then settle_apply records it. " +
          "It types the user's details into the employer's site, so use it only when the user asked for exactly that; on a server without a screen and no laptop Chrome set up, it says so and opens nothing. " +
          "search_jobs, more_jobs, test_connection of a portal and update_job_agent with run_now spend searches from the user's paid portal plans (JSearch, SerpApi): run them when the user asks for a search, not again on your own, and never in a loop. " +
          "Tools marked destructive send email, delete or can't be undone: use them only when the user asked for exactly that, after telling them what will happen. " +
          "Links in answers open the screen in Dossier where the user sees the result.",
      },
    ),
  );

  tools.push(
    server.registerTool(
      "search_jobs",
      {
        title: "Search for jobs",
        description:
          "Searches every job portal switched on in Settings → Job search that lists jobs in the country, and keeps what they find in Positions. A portal that limits searches, such as JSearch, counts it as one of them. " +
          "Keep the keywords to a title or two or three words (get_search_words suggests them): a whole headline finds nothing. " +
          "Returns a search_id and numbered postings; pass both to get_posting, save_job_scores or save_application, or the search_id to more_jobs.",
        inputSchema: z.object({
          keywords: z.string().trim().min(1).max(200).describe("Job title, skill or company, e.g. 'product designer'"),
          place: z.string().max(200).optional().describe("City or region. Defaults to the profile's city. Use '' for the whole country."),
          country: z.string().max(60).optional().describe("Country name or ISO code, e.g. 'Germany' or 'de'. Defaults to the profile's country."),
          remote_only: z.boolean().optional().describe("Only remote postings."),
          radius_km: z.literal(RADII_KM).optional(),
          posted_within: z.enum(POSTED).optional().describe("any, day, 3days, week or month. Defaults to month."),
          experience: z
            .enum(LEVELS)
            .optional()
            .describe(
              "The experience level, as the Level in Positions' search: any, intern, junior (entry level), mid, senior or lead. Defaults to any. " +
                "Postings for another level are left out, so a page can come back short: more_jobs has the next.",
            ),
          pay_min: z
            .number()
            .int()
            .positive()
            .max(PAY_MIN_MOST)
            .optional()
            .describe(
              "The least it should pay: an amount a year, in the currency of the country searched (EUR for Germany). Postings whose range starts under it are left out and never reach Positions. " +
                "Postings that say no salary, or pay in another currency, are kept: nothing is converted.",
            ),
        }),
        annotations: { readOnlyHint: false, openWorldHint: true },
      },
      async (input) => {
        const { basics } = await loadProfile();
        const country = countryCodeFor(input.country ?? basics.country) || (input.country?.trim().length === 2 ? input.country.trim().toLowerCase() : "");
        if (!country) return failure("Say which country to search in, e.g. country: 'Germany'.");
        const remoteOnly = input.remote_only ?? false;
        const query: SearchQuery = {
          keywords: input.keywords,
          place: remoteOnly ? "" : (input.place ?? basics.city).trim(),
          country,
          radiusKm: input.radius_km ?? DEFAULT_RADIUS_KM,
          remoteOnly,
          postedWithin: input.posted_within ?? "month",
          // Left out rather than "any", as Find jobs does (public issue 100).
          ...(input.experience ? { experience: input.experience } : {}),
          ...(input.pay_min ? { payMin: input.pay_min } : {}),
        };
        const ran = await runSearch(query, { wait: true });
        if (!ran.ok) return failure(ran.message);
        const search = await loadSearch(ran.id);
        if (!search) return failure("The search ran, but couldn't be read back. Try again.");
        return text({
          search_id: search.id,
          searched: searchedLine(query, countryName(country)),
          // The portals that answered, and those that failed or were skipped, with why (E22-4).
          portals: portalsAnswered(search.portals),
          problems: portalProblems(search.portals),
          found: search.postings.length,
          // Employers on the user's list in Settings → Job search (#236): never kept, so there's nothing to score.
          left_out_by_employer_list: search.portals.reduce((sum, portal) => sum + (portal.employers ?? 0), 0) || undefined,
          more_available: hasMore(search.portals),
          postings: await herGerman().then((german) => search.postings.map((posting, index) => postingLine(posting, index + 1, german))),
          link: linkTo(`/jobs?search=${search.id}`),
        });
      },
    ),
  );

  tools.push(
    server.registerTool(
      "more_jobs",
      {
        title: "Show more jobs",
        description: "The next page of a search from search_jobs, from the portals that have more. A portal that limits searches counts it as one of them.",
        inputSchema: z.object({ search_id: z.string().min(1).max(100) }),
        annotations: { readOnlyHint: false, openWorldHint: true },
      },
      async ({ search_id }) => {
        const before = await prisma.postingSearch.findUnique({ where: { id: search_id }, select: { found: true } });
        if (!before) return failure("That search is no longer kept. Search again.");
        const more = await showMoreFor(search_id, { wait: true });
        if (!more.ok) return failure(more.message);
        return text({
          search_id,
          added: more.postings.length,
          more_available: more.next !== null,
          postings: await herGerman().then((german) => more.postings.map((posting, index) => postingLine(posting, before.found + index + 1, german))),
        });
      },
    ),
  );

  tools.push(
    server.registerTool(
      "list_agent_candidates",
      {
        title: "List what the job agent found",
        description:
          "Lists the postings the job agent found, as Positions keeps them, best fit first: each one's posting_id, how many of its requirements the profile covers with the reasons, " +
          "its fit estimate out of 100 when the scoring engine added it up, the agent searches that found it, and the application_id of its draft when there is one. " +
          "Pass posting_id to get_posting, save_job_scores or save_application. Reads only.",
        inputSchema: z.object({
          limit: z.number().int().min(1).max(50).optional().describe("Maximum candidates to return (default 20, up to 50)"),
        }),
        annotations: { readOnlyHint: true },
      },
      async ({ limit }) => {
        const { postings, total } = await listLibrary({ ...DEFAULT_FILTERS, found: FOUND_BY_AGENT, sort: "fit" });
        return text({
          total,
          candidates: postings.slice(0, limit ?? 20).map((posting) => {
            const applicationId = posting.state.applicationId ?? posting.state.agent?.applicationId ?? undefined;
            const fit = posting.state.score;
            // Coverage leads, as on every screen since 1.15; the estimate is a second reading (#530).
            const coverage = fit ? coverageOf(fit) : null;
            return {
              posting_id: posting.state.postingId,
              title: posting.title,
              company: posting.company,
              place: posting.place,
              remote: posting.remote,
              salary: posting.salary || undefined,
              url: posting.url || undefined,
              covers: coverage && coverage.total > 0 ? `${coverage.hit} of ${coverage.total} requirements` : undefined,
              fit: coverage ? fitWords(coverage) : undefined,
              fit_estimate: fitEstimateOf(fit)?.score,
              reasons: fit?.reasons.length ? fit.reasons : undefined,
              red_flags: fit?.redFlags.length ? fit.redFlags : undefined,
              searches: posting.state.agentSearches.length ? posting.state.agentSearches : undefined,
              status: posting.state.agent?.status ?? (posting.state.saved ? "SAVED" : posting.state.dismissed ? "DISMISSED" : "OPEN"),
              application_id: applicationId,
              application_link: applicationId ? linkTo(`/applications/${applicationId}`) : undefined,
            };
          }),
          link: linkTo("/jobs?found=agent"),
        });
      },
    ),
  );

  tools.push(
    server.registerTool(
      "save_job_scores",
      {
        title: "Save fit scores for postings",
        description:
          "Saves how well postings fit a profile (from a search_jobs search by number, or handed over by posting_id), so Positions shows how many of each posting's requirements the profile covers, with the reasons. " +
          "Read the profile with get_profile first, and the whole posting with get_posting when the snippet is too short to judge. " +
          "For each posting, answer the questions Dossier's scoring models answer: each requirement, whether it's a must-have and whether the profile shows it; then work, extra activities, education, seniority and location. Dossier adds the answers up. " +
          "Never invent experience, and never use age, gender, nationality or any other protected characteristic.",
        inputSchema: z.object({
          search_id: z.string().max(100).optional().describe("The search the numbered postings are from"),
          scores: z
            .array(
              answersSchema.extend({
                number: z.number().int().min(1).optional().describe("The posting's number in the search"),
                posting_id: z.string().max(100).optional().describe("Instead of a number: a posting Dossier handed over"),
              }),
            )
            .min(1)
            .max(50),
          profile: profileInput.describe("The profile from get_profile the scores are against; the first when left out"),
        }),
        annotations: { readOnlyHint: false, idempotentHint: true },
      },
      async ({ search_id, scores, profile }) => {
        // Each posting keeps a score per profile (E25-5).
        const chosen = await profileNamed(profile);
        if ("error" in chosen) return failure(chosen.error);
        // As in Dossier, nothing scores against a profile until the user has chosen its levels (E24-3).
        const waiting = await levelsProblem(chosen.id);
        if (waiting) return failure(`${waiting.message} Ask the user which levels it's for and save them with set_profile_levels, or they choose them in Profile → Jobs it's for: ${linkTo(waiting.href)}`);
        const search = search_id ? await prisma.postingSearch.findUnique({ where: { id: search_id }, select: { id: true } }) : null;
        if (search_id && !search) return failure("That search is no longer kept. Search again.");
        const kept = search ? await postingsOfSearch(search.id) : [];
        const saved: { number?: number; posting_id?: string; title: string; covered: string; fit: string }[] = [];
        const missing: (number | string)[] = [];
        for (const entry of scores) {
          const row = entry.posting_id ? await prisma.posting.findUnique({ where: { id: entry.posting_id } }) : null;
          const posting = row ? foundFromPosting(row) : entry.number ? kept[entry.number - 1] : undefined;
          if (!posting) {
            missing.push(entry.posting_id ?? entry.number ?? "?");
            continue;
          }
          // The requirements stand in for the posting's numbered lines, which the AI model answers by number.
          const requirements = entry.requirements.map((requirement, line) => ({
            line,
            kind: requirement.must_have ? ("must" as const) : ("nice" as const),
            covered: requirement.covered,
            evidence: requirement.evidence ?? "",
            skill: requirement.skill ?? "",
          }));
          const fit = fitFromAnswers(factorsFrom({ ...entry, requirements }, entry.requirements.map((requirement) => requirement.text)));
          await saveScore(posting, fit, WRITTEN_IN_CLAUDE, chosen.id);
          const coverage = coverageOf(fit);
          saved.push({ number: entry.number, posting_id: entry.posting_id, title: posting.title, covered: `${coverage.hit} of ${coverage.total}`, fit: fitWords(coverage) });
        }
        return text({ saved, not_found: missing.length > 0 ? missing : undefined, link: linkTo(search_id ? `/jobs?search=${search_id}` : "/jobs?view=saved") });
      },
    ),
  );

  tools.push(
    server.registerTool(
      "list_applications",
      {
        title: "List applications",
        description: "The user's applications in Dossier, newest activity first, with their status. Optionally only one status.",
        inputSchema: z.object({
          status: z.enum(ApplicationStatus).optional().describe("DRAFT, SENT, SCREENING, INTERVIEW, OFFER, ACCEPTED, REJECTED or DECLINED"),
          include_archived: z.boolean().optional(),
          limit: z.number().int().min(1).max(100).optional(),
        }),
        annotations: { readOnlyHint: true },
      },
      async ({ status, include_archived, limit }) => {
        const rows = await prisma.application.findMany({
          where: { awaitingReview: false, ...(status ? { status } : {}), ...(include_archived ? {} : { archivedAt: null }) },
          orderBy: { updatedAt: "desc" },
          take: limit ?? 30,
          select: { id: true, title: true, company: true, role: true, location: true, status: true, updatedAt: true, postingUrl: true },
        });
        return text(
          rows.map((row) => ({
            id: row.id,
            title: row.title,
            company: row.company,
            role: row.role,
            location: row.location,
            status: statusInfo(row.status).label,
            updated: row.updatedAt.toISOString().slice(0, 10),
            posting: row.postingUrl || undefined,
            link: linkTo(`/applications/${row.id}`),
          })),
        );
      },
    ),
  );

  tools.push(
    server.registerTool(
      "get_application",
      {
        title: "Read an application",
        description:
          "One application with its posting, how the profile matches it, and the tailored resume and cover letter as text, as they are now: " +
          "each part of the resume with its id in brackets and its title line, and a note on a part the user added that the profile doesn't have; " +
          "and once there are, its interview rounds, offer and drafted message. Private notes and contact details are left out.",
        inputSchema: z.object({ id: z.string().min(1).max(100) }),
        annotations: { readOnlyHint: true },
      },
      async ({ id }) => {
        const application = await prisma.application.findUnique({
          where: { id, awaitingReview: false },
          select: {
            id: true,
            title: true,
            company: true,
            role: true,
            location: true,
            mode: true,
            salary: true,
            status: true,
            postingUrl: true,
            postingText: true,
            match: true,
            sentAt: true,
            language: true,
            frozen: true,
            profileId: true,
            documents: { select: { kind: true, units: true } },
            interviews: { select: { id: true, round: true, at: true, minutes: true, place: true, people: true, notes: true, prep: true } },
            offer: true,
            messageDraft: true,
            workSample: true,
          },
        });
        if (!application) return failure("That application no longer exists.");
        const doc = (kind: DocumentKind) => documentText(application.documents.find((document) => document.kind === kind)?.units);
        // The resume as edited: its title lines and its own parts are in its copy of the profile, once it has one.
        const profile = await profileOfApplication(application.frozen, application.profileId);
        const resume = resumeText(application.documents.find((document) => document.kind === DocumentKind.RESUME)?.units, profile, readFrozenCopy(application.frozen)?.added ?? [], application.language || "English");
        const timeZone = application.interviews.length > 0 ? await lastKnownTimeZone() : undefined;
        return text({
          id: application.id,
          title: application.title,
          company: application.company,
          role: application.role,
          location: application.location,
          mode: application.mode,
          salary: application.salary,
          status: statusInfo(application.status).label,
          posting_url: application.postingUrl || undefined,
          posting: application.postingText.slice(0, 20_000),
          match: application.match,
          resume,
          cover_letter: doc(DocumentKind.COVER_LETTER),
          // What came after applying (1.15), as its page's Interview and Offer columns keep it.
          sent_on: application.sentAt?.toISOString().slice(0, 10),
          interviews: timeZone ? roundsView(application.interviews, timeZone) : undefined,
          time_zone: timeZone,
          offer: offerView(application.offer) ?? undefined,
          message_draft: messageDraftView(application.messageDraft),
          work_sample: application.workSample ? "get_work_sample reads it" : undefined,
          link: linkTo(`/applications/${application.id}`),
        });
      },
    ),
  );

  tools.push(
    server.registerTool(
      "get_posting",
      {
        title: "Read a posting",
        description:
          "The whole text of a job posting, from a search (search_id and number), one Dossier handed over (posting_id or paste_id) or a link (posting_url), to write an application from or score.",
        inputSchema: z.object({
          posting_id: postingSource.posting_id,
          paste_id: postingSource.paste_id,
          search_id: postingSource.search_id,
          number: postingSource.number,
          posting_url: postingSource.posting_url,
        }),
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      async (input) => {
        const posting = await resolvePosting(input);
        if ("error" in posting) return failure(posting.error);
        return text({ url: posting.url || undefined, title: posting.title, company: posting.company, place: posting.place, text: posting.text });
      },
    ),
  );

  tools.push(
    server.registerTool(
      "save_application",
      {
        title: "Save an application you wrote",
        description:
          "Saves a tailored resume and cover letter you wrote as a Draft application in Dossier, where the user can review, edit and download them as PDFs. " +
          "Give the posting (posting_id or paste_id when Dossier handed it over, search_id and number, posting_url or posting_text), its details, the resume (by the ids from get_profile) and the letter. " +
          "You choose what goes on the resume: list the projects that fit this job, and with section_items the items of the user's own sections that do. " +
          "A project you don't list, and an item you don't list once you give section_items, isn't on the resume: Dossier keeps it under “Left out”, where the user can put it back. " +
          "Every role stays, with its own bullets when you don't list it, so the work history has no gaps. " +
          "Only use facts from the profile. Nothing is sent. A posting gets one application: one that has an application already, or one being written, answers with it and nothing is saved; " +
          "to change an application already saved, use update_application instead of saving it again.",
        inputSchema: z.object({
          ...postingSource,
          details: writtenDetailsSchema,
          resume: writtenResumeSchema,
          cover_letter: writtenLetterSchema,
          match: writtenMatchSchema.describe("What the posting asks for and whether the profile covers it, partly covers it, or has a gap; Dossier shows it as the application's match"),
          note: z.string().max(2000).optional().describe("What the user asked to stress, kept with the application"),
          profile: profileInput.describe("The profile from get_profile the resume was written from; the first when left out"),
        }),
        annotations: { readOnlyHint: false, openWorldHint: true },
      },
      async ({ details, resume, cover_letter, match, note, profile, ...source }) => {
        const chosen = await profileNamed(profile);
        if ("error" in chosen) return failure(chosen.error);
        const posting = await resolvePosting(source);
        if ("error" in posting) return failure(posting.error);
        // One application per posting, as Prepare it for me and draft_application keep it (audit round 2).
        const existing = posting.postingId ? await postingApplication(posting.postingId) : { jobId: null, applicationId: await sameLinkApplication(posting.url) };
        if (existing.applicationId) {
          return text({
            application_id: existing.applicationId,
            status: "exists",
            message: "This posting has an application already, so nothing was saved.",
            next: "Read it with get_application; to put what you wrote in it, use update_application on this application_id.",
            link: linkTo(`/applications/${existing.applicationId}`),
          });
        }
        if (existing.jobId) {
          return text({
            task_id: existing.jobId,
            status: "being written",
            message: "Dossier is writing this posting's application already, so nothing was saved.",
            next: "Follow it with check_task; once it's done, change it with update_application.",
          });
        }
        const saved = await saveWrittenApplication({
          profileId: chosen.id,
          posting: posting.text.slice(0, 100_000),
          postingUrl: posting.url.slice(0, 2000),
          postingId: posting.postingId,
          details,
          resume,
          letter: cover_letter,
          match,
          note: note ?? "",
        });
        return text({
          application_id: saved.applicationId,
          status: "Draft",
          link: linkTo(`/applications/${saved.applicationId}`),
          check_these: saved.unverified.length > 0 ? saved.unverified : undefined,
          next: saved.unverified.length > 0 ? "Dossier marked names or numbers it couldn't find in the profile or posting; tell the user to check them." : undefined,
        });
      },
    ),
  );

  tools.push(
    server.registerTool(
      "update_application",
      {
        title: "Change a draft application",
        description:
          "Replaces the resume, the cover letter or the match of a Draft application, for changes the user asks for after save_application. " +
          "Read it with get_application first and keep what the user changed by hand. Give only the parts that change, each whole, in save_application's form; the rest stays. " +
          "In a resume, a role, project or degree you don't name stays as it is; one the user added to this resume goes by the id get_application shows after its kind (experience:…, project:…, education:…). " +
          "Nothing is added to or removed from the documents: that's the user's to do in Dossier. " +
          "Only a Draft can be changed. Only use facts from the profile. Nothing is sent.",
        inputSchema: z.object({
          application_id: z.string().min(1).max(100),
          change: z.string().trim().min(1).max(200).describe("What the user asked to change, in a few words, e.g. 'Shorter first bullet'; shown in the document's history"),
          resume: writtenResumeSchema.optional(),
          cover_letter: writtenLetterSchema.optional(),
          // Without save_application's default: a match left out stays as it is.
          match: writtenMatchSchema.unwrap().optional(),
        }),
        annotations: { readOnlyHint: false, idempotentHint: true },
      },
      async ({ application_id, change, resume, cover_letter, match }) => {
        if (!resume && !cover_letter && !match) return failure("Give the resume, cover_letter or match to change.");
        const revised = await reviseWrittenApplication(application_id, { resume, letter: cover_letter, match, change });
        if ("error" in revised) return failure(revised.error);
        return text({
          application_id,
          status: "Draft",
          link: linkTo(`/applications/${application_id}`),
          check_these: revised.unverified.length > 0 ? revised.unverified : undefined,
          next: revised.unverified.length > 0 ? "Dossier marked names or numbers it couldn't find in the profile or posting; tell the user to check them." : undefined,
        });
      },
    ),
  );

  tools.push(
    server.registerTool(
      "draft_application",
      {
        title: "Have Dossier draft an application",
        description:
          "Has Dossier's own AI model draft the application, only when an AI provider is set up in Dossier's settings. " +
          "A posting Positions keeps (posting_id, or search_id and number) is prepared as Prepare it for me on Positions does it: it gets one application, and the email too when the employer takes applications by email; " +
          "a posting that has one already answers with it. Without an AI model, write it yourself with get_profile, get_posting and save_application. " +
          "Takes one to three minutes: follow it with check_task.",
        inputSchema: z.object({
          ...postingSource,
          note: z.string().max(2000).optional().describe("Anything the documents should stress, in the user's words"),
          profile: profileInput.describe("The profile to write it from; left out, the one that fits the posting best, else the first"),
        }),
        annotations: { readOnlyHint: false, openWorldHint: true },
      },
      async ({ note, profile, ...source }) => {
        if (!(await isAiUsable())) {
          return failure("Dossier has no AI model of its own set up. Write the application yourself: get_profile, get_posting, then save_application.");
        }
        const chosen = await profileNamed(profile);
        if ("error" in chosen) return failure(chosen.error);
        // The one writer Positions' Prepare it for me uses, so a posting it keeps gets one application (round 2 of the audit).
        const prepare = async (postingId: string) => {
          const prepared = await startPreparing(postingId, { profileId: profile === undefined ? null : chosen.id, note: note ?? "" });
          if (!prepared.applicationId) return started(prepared.jobId!, { posting_id: postingId, link: linkTo("/jobs") });
          return text({
            application_id: prepared.applicationId,
            status: "exists",
            message: "This posting has an application already, so no second one is made.",
            next: "get_application reads it.",
            link: linkTo(`/applications/${prepared.applicationId}`),
          });
        };
        // Prepared from what Positions keeps, as its button does: nothing to fetch.
        if (source.posting_id) return prepare(source.posting_id);
        const posting = await resolvePosting(source);
        if ("error" in posting) return failure(posting.error);
        // A posting from a search is kept in Positions first, then prepared the same way.
        if (posting.postingId) return prepare(posting.postingId);
        const jobId = await startJob(connectorDraftJob, {
          posting: posting.text.slice(0, 100_000),
          postingUrl: posting.url.slice(0, 2000),
          note: note ?? "",
          postingId: null,
          profileId: chosen.id,
        });
        return started(jobId);
      },
    ),
  );

  tools.push(
    server.registerTool(
      "mark_postings",
      {
        title: "Save or dismiss postings",
        description:
          "Saves postings to Positions' Saved, or dismisses them, as Positions' own buttons do, by their number in a search from search_jobs or more_jobs or by posting_id. " +
          "A dismissed posting stays out of later searches and the job agent's finds, and its text is cleared; the user can bring it back from Positions' Dismissed tab, and its text is fetched again when it's opened. " +
          "A dismissal can carry a short reason, such as 'agency role', which the Dismissed tab shows and bringing it back clears. " +
          "Nothing is deleted. Up to 20 at a time.",
        inputSchema: z.object({
          action: z.enum(["save", "dismiss"]),
          postings: z
            .array(
              z.object({
                posting_id: z.string().max(100).optional(),
                search_id: z.string().max(100).optional(),
                number: z.number().int().min(1).optional(),
                reason: z.string().max(DISMISS_REASON_MAX).optional().describe("Why this one is dismissed, in place of the reason for all"),
              }),
            )
            .min(1)
            .max(20)
            .describe("Each by posting_id, or by search_id and its number in that search"),
          reason: z.string().max(DISMISS_REASON_MAX).optional().describe("Why they're dismissed, a few words; only with dismiss"),
        }),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      },
      async ({ action, postings, reason }) => {
        const changed: { posting_id: string; title: string; company: string; reason?: string }[] = [];
        const problems: string[] = [];
        for (const [index, ref] of postings.entries()) {
          const found = await markedPosting(ref);
          if ("error" in found) {
            problems.push(`Posting ${index + 1}: ${found.error}`);
            continue;
          }
          if (action === "save") await savePosting(found.posting);
          else await dismissPosting(found.posting, ref.reason ?? reason ?? "");
          const row = await prisma.posting.findUniqueOrThrow({
            where: { source_externalId: { source: found.posting.source, externalId: found.posting.externalId } },
            select: { id: true, dismissReason: true },
          });
          changed.push({ posting_id: row.id, title: found.posting.title, company: found.posting.company, reason: row.dismissReason || undefined });
        }
        if (changed.length === 0) return failure(problems.join(" "));
        return text({
          [action === "save" ? "saved" : "dismissed"]: changed,
          problems: problems.length > 0 ? problems : undefined,
          undo: action === "dismiss" ? "Each can be brought back from the Dismissed tab in Positions." : undefined,
          link: linkTo(action === "save" ? "/jobs?show=saved" : "/jobs?show=dismissed"),
        });
      },
    ),
  );

  tools.push(
    server.registerTool(
      "track_application",
      {
        title: "Add an application without documents",
        description:
          "Adds an application to keep track of, at any stage, as New application's Just track it does: no resume or cover letter is written, and Dossier's AI isn't used. " +
          "Give the company or the role, where it stands (not_sent for one the user hasn't applied to yet, or a later status), the day it was sent when it was, and the posting when there is one " +
          "(posting_id, search_id and number, paste_id, posting_url or posting_text; none is fetched). One started from a posting in Positions shows there as applied for. " +
          "A posting gets one application: one that has an application already, or one being written, answers with it and nothing is added. " +
          "To have documents written, use save_application or draft_application instead.",
        inputSchema: z.object({
          company: z.string().trim().max(200).optional().describe("The employer; the posting's when left out"),
          role: z.string().trim().max(200).optional().describe("The job's title; the posting's when left out"),
          stands: z.enum(TRACK_STANDS).describe("not_sent (a Draft), sent, screening, interview, offer, accepted, rejected or declined"),
          sent_on: z.iso.date().optional().describe("The day it was sent, 2026-12-01; needed unless it's not_sent"),
          apply_by: z.iso.date().optional().describe("The day to apply by, for one not sent yet"),
          note: z.string().max(5000).optional().describe("A private note to keep with it"),
          ...postingSource,
          profile: profileInput,
        }),
        annotations: { readOnlyHint: false, openWorldHint: false },
      },
      async ({ company, role, stands, sent_on, apply_by, note, profile, ...source }) => {
        const chosen = await profileNamed(profile);
        if ("error" in chosen) return failure(chosen.error);
        const posting = await trackedPosting(source);
        if ("error" in posting) return failure(posting.error);
        const named = { company: company?.trim() || posting.company?.trim() || "", role: role?.trim() || posting.title?.trim() || "" };
        if (!named.company && !named.role) return failure("Give the company or the role.");
        const status = stands === "not_sent" ? ApplicationStatus.DRAFT : (stands.toUpperCase() as ApplicationStatus);
        if (status !== ApplicationStatus.DRAFT) {
          if (!sent_on) return failure("Give the day it was sent as sent_on, or stands: not_sent.");
          // A day ahead allows for time zones east of the server's.
          if (Date.parse(`${sent_on}T00:00:00Z`) > Date.now() + 24 * 60 * 60 * 1000) return failure("The day it was sent can't be in the future.");
        }
        // One application per posting, as save_application keeps it (jobauto fork).
        const existing = posting.postingId ? await postingApplication(posting.postingId) : { jobId: null, applicationId: await sameLinkApplication(posting.url) };
        if (existing.applicationId) {
          return text({
            application_id: existing.applicationId,
            status: "exists",
            message: "This posting has an application already, so none was added.",
            next: "Read it with get_application; move it along with set_application_status, which takes sent_on for one sent before today.",
            link: linkTo(`/applications/${existing.applicationId}`),
          });
        }
        if (existing.jobId) {
          return text({
            task_id: existing.jobId,
            status: "being written",
            message: "Dossier is writing this posting's application already, so none was added.",
            next: "Follow it with check_task; once it's done, move it along with set_application_status.",
          });
        }
        const applicationId = await createTrackedApplication({
          ...named,
          posting: posting.text,
          postingUrl: posting.url,
          status,
          sentOn: status === ApplicationStatus.DRAFT ? null : sent_on,
          deadline: status === ApplicationStatus.DRAFT ? (apply_by ?? null) : null,
          note: note ?? "",
          profileId: chosen.id,
          postingId: posting.postingId,
        });
        return text({ application_id: applicationId, status: statusInfo(status).label, documents: "none", link: linkTo(`/applications/${applicationId}`) });
      },
    ),
  );

  tools.push(
    server.registerTool(
      "set_application_status",
      {
        title: "Move an application",
        description:
          "Changes an application's status, e.g. to SENT once the user has applied, or INTERVIEW. It only records the change; nothing is sent. " +
          "For one sent before today, give sent_on, as Just track it does in New application.",
        inputSchema: z.object({
          id: z.string().min(1).max(100),
          status: z.enum(ApplicationStatus),
          sent_on: z.iso.date().optional().describe("The day it was sent, YYYY-MM-DD, while it isn't marked sent yet"),
        }),
        annotations: { readOnlyHint: false, idempotentHint: true },
      },
      async ({ id, status, sent_on }) => {
        if (sent_on) {
          if (status === ApplicationStatus.DRAFT) return failure("sent_on goes with SENT or a later status.");
          // A day ahead allows for time zones east of the server's, as Just track it does.
          if (Date.parse(`${sent_on}T00:00:00Z`) > Date.now() + 24 * 60 * 60 * 1000) return failure("The day it was sent can't be in the future.");
          const before = await prisma.application.findUnique({ where: { id }, select: { sentAt: true } });
          if (!before) return failure("That application no longer exists.");
          if (before.sentAt) return failure(`It's marked sent on ${before.sentAt.toISOString().slice(0, 10)} already; sent_on is only for one not marked sent yet.`);
        }
        // A job agent draft waiting for review is approved first, as moving it on the Agent screen does.
        if (status !== ApplicationStatus.DRAFT) {
          const pending = await prisma.agentCandidate.findFirst({ where: { applicationId: id, application: { awaitingReview: true } }, select: { id: true } });
          if (pending) await approveCandidate(pending.id);
        }
        const result = sent_on && status !== ApplicationStatus.DRAFT ? await moveAsSentOn(id, sent_on, status) : await applyStatusChange(prisma, id, status);
        if (result.outcome === "not-found") return failure("That application no longer exists.");
        if (result.outcome === "changed") await prepareOnStatus(id, status);
        return text({ id, status: statusInfo(status).label, changed: result.outcome !== "unchanged", sent_on });
      },
    ),
  );

  // The fork's groups of tools, one per screen: each tool they register is kept in `tools` as well.
  const context: ToolContext = { server: collecting(server, tools), linkTo, clientName };
  registerTodayTools(context);
  registerProfileTools(context);
  registerDocumentTools(context);
  registerApplicationTools(context);
  registerInterviewTools(context);
  registerApplyTools(context);
  registerPostingTools(context);
  registerRecruiterTools(context);
  registerCareersTools(context);
  registerPrepTools(context);
  registerTaskTools(context);
  registerAgentTools(context);
  registerInboxTools(context);
  registerSettingsTools(context);

  // A read-only personal token (E38-5): only the tools marked as reading, so one that writes can't be called.
  if (readOnly) for (const tool of tools) if (tool.annotations?.readOnlyHint !== true) tool.remove();
  return server;
}
