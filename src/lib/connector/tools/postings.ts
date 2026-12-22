import "server-only";

import { createHash } from "node:crypto";

import { z } from "zod";

import { isAiUsable } from "@/lib/ai/config";
import { moveBack, removeArchived } from "@/lib/archive";
import type { ProfileGerman } from "@/lib/german-need";
import { countryName } from "@/lib/job-search/countries";
import {
  DEFAULT_FILTERS,
  DEFAULT_RADIUS_KM,
  describeSearch,
  libraryHref,
  linkKey,
  postingKey,
  safeLink,
  sourceIdSchema,
  type FoundPosting,
  type LibraryFilters,
  type ShownPosting,
} from "@/lib/job-search/search";
import { CLIENT_SOURCE, searchSourcesName, sourceInfo } from "@/lib/job-search/sources";
import { searchChips, searchWords } from "@/lib/job-search/suggestions";
import { findUnfinishedJobs, startJob } from "@/lib/jobs/runner";
import { scoreJobKey, scorePostingJob } from "@/lib/jobs/score-posting";
import { listLibrary, markAllSeen, markSeen, splitPosting } from "@/lib/library";
import { missedHref, missedLine } from "@/lib/missed";
import { readMissed } from "@/lib/missed-data";
import { COVERS, coverageOf } from "@/lib/posting-coverage";
import { addClientSearch, listSearches, loadSearch, removeSearch, type KnownJob } from "@/lib/posting-searches";
import { dismissPosting, foundFromPosting, postingStates, savePosting, unmarkPosting } from "@/lib/postings";
import { prisma } from "@/lib/prisma";
import { loadProfile } from "@/lib/profile-data";
import { profileNamed, scoreLevelsProblem } from "@/lib/profiles";
import { scoringProblem } from "@/lib/scoring";
import { loadScoringConfig } from "@/lib/scoring/config";
import { hasFieldProfile } from "@/lib/field-data";
import { FIELD_WARNING, fieldLabel, fieldMatch } from "@/lib/field-match";
import { lastKnownTimeZone } from "@/lib/time-zone";

import { chooseProfile, failure, hasMore, herGerman, portalProblems, postingLine, profileInput, started, text, type ToolContext } from "../kit";

// Positions (E22-5): the library of postings every search keeps, its tabs
// and filters, the searches that found them, and Dossier's own scoring
// (jobauto fork, rebuilt on 1.15's Positions). What the Positions screen
// shows, and what its buttons do. Start application has no tool of its own:
// draft_application and save_application start one from the same postings,
// by search_id and number or posting_id, and keep the posting with it as the
// button does. The fork's Saved, Dismissed and Past searches tabs and its
// From filter are Positions' Show and Portal filters now.

/** What list_postings lists: Positions' Show tabs, the Archive, the searches that found them ("Found by"), and the dashboard's You may have missed (missed.ts). */
const LISTS = ["open", "new", "saved", "applied", "dismissed", "archive", "searches", "missed"] as const;
type List = (typeof LISTS)[number];
/** Listed without a view: as Find jobs' three lists were. */
const DEFAULT_LISTS: readonly List[] = ["saved", "dismissed", "searches"];
const CHANGES = ["save", "unsave", "dismiss", "restore", "move_back", "remove", "not_same_job", "seen"] as const;
/** The changes made to the posting's row in Dossier, as the Archive's and a posting's buttons make them (jobauto fork). */
type RowChange = "move_back" | "remove" | "not_same_job" | "seen";
const isRowChange = (action: (typeof CHANGES)[number]): action is RowChange => ["move_back", "remove", "not_same_job", "seen"].includes(action);

/** What each change does, as the button on a posting does it. */
const CHANGE: Record<Exclude<(typeof CHANGES)[number], RowChange>, (posting: FoundPosting) => Promise<unknown>> = {
  save: savePosting,
  unsave: (posting) => unmarkPosting(posting, "saved"),
  dismiss: dismissPosting,
  // Bring back, as on Dismissed: open again, not in Saved.
  restore: (posting) => unmarkPosting(posting, "dismissed"),
};

const SEARCH_GONE = "That search is no longer kept. Search again.";

/** A posting from a list as Claude sees it: by its posting_id, with the application made from it, and its mark when it's in her field (field-match.ts). */
function keptLine(posting: ShownPosting, german: ProfileGerman, inField = false) {
  // Its posting_id leads; since 1.16 every posting line has one (kit.ts).
  const { number, applied, posting_id, ...line } = postingLine(posting, 0, german);
  void number;
  void applied;
  return {
    posting_id,
    ...line,
    // A word match until it's scored, and it can be wrong: the user reads the posting before applying.
    in_your_field: inField && fieldMatch(posting) ? fieldLabel(coverageOf(posting.state.score)) : undefined,
    dismissed: posting.state.dismissed || undefined,
    archived: posting.state.archived || undefined,
    // Not opened or acted on yet: update_postings' seen marks it seen.
    new: posting.state.new || undefined,
    application_id: posting.state.applicationId ?? undefined,
  };
}

/** The posting a change names: from the search by its number, or kept in Dossier by its posting_id; null when it isn't there. */
async function postingFor(ref: { number?: number; posting_id?: string }, searched: readonly ShownPosting[]): Promise<FoundPosting | null> {
  if (ref.posting_id) {
    const row = await prisma.posting.findUnique({ where: { id: ref.posting_id } });
    return row ? foundFromPosting(row) : null;
  }
  const shown = ref.number ? searched[ref.number - 1] : undefined;
  if (!shown) return null;
  const { state, ...posting } = shown;
  void state;
  return posting;
}

/** Every posting the filters show from `start`, at most `take` of them, and how many there are in all. */
async function libraryPage(filters: LibraryFilters, start: number, take: number): Promise<{ postings: ShownPosting[]; total: number }> {
  const postings: ShownPosting[] = [];
  let page = await listLibrary(filters, { offset: start });
  postings.push(...page.postings);
  while (postings.length < take && page.more) {
    page = await listLibrary(filters, { offset: start + postings.length });
    postings.push(...page.postings);
  }
  return { postings: postings.slice(0, take), total: page.total };
}

/** One job an AI client found, as add_found_jobs takes it. */
const foundJob = z.object({
  title: z.string().trim().min(1).max(500),
  company: z.string().trim().max(300).default(""),
  place: z.string().trim().max(300).default("").describe("City or region, as the posting says"),
  url: z.url({ protocol: /^https?$/ }).max(2000).describe("The posting's own page, where it can be read and applied to"),
  description: z.string().max(100_000).default("").describe("The posting's text, or what you know of it; Dossier reads the page itself when this is short"),
  salary: z.string().trim().max(200).default(""),
  posted: z.iso.date().optional().describe("When it was posted, e.g. 2026-10-28"),
  remote: z.boolean().optional(),
  found_on: z.string().trim().max(100).default("").describe("The site you found it on, e.g. LinkedIn or the company's careers page"),
});

/**
 * A job an AI client found, in the shape every posting has. Its id comes from
 * its link, so the same job added twice is the same posting in Positions.
 */
function postingFromClient(job: z.output<typeof foundJob>): FoundPosting {
  const url = safeLink(job.url);
  return {
    source: CLIENT_SOURCE,
    externalId: createHash("sha256").update(linkKey(url) || url).digest("hex").slice(0, 32),
    title: job.title,
    company: job.company,
    place: job.place,
    remote: job.remote ?? null,
    salary: job.salary,
    postedAt: job.posted ? new Date(`${job.posted}T00:00:00Z`).toISOString() : null,
    url,
    via: job.found_on,
    description: job.description.trim(),
    complete: false,
  };
}

/** Why a job an AI client gave wasn't added, as the client tells the user, with the id to find it by. */
function skippedWhere(known: KnownJob) {
  switch (known.where) {
    case "application":
      return { reason: "already applied to", application_id: known.applicationId };
    case "saved":
      return { reason: "already saved", posting_id: known.postingId };
    case "dismissed":
      return { reason: "dismissed before", posting_id: known.postingId };
    case "search":
      return {
        reason:
          known.source === "CLIENT"
            ? `already added by ${known.addedBy || "an AI client"}`
            : known.source === "CAREERS"
              ? `already found on ${known.addedBy ? `${known.addedBy}'s careers page` : "a careers page"}`
              : `already found by ${sourceInfo(known.source).name}`,
        search_id: known.searchId,
        number: known.number,
      };
    case "agent":
      return { reason: "the job agent already found it" };
    case "twice":
      return { reason: "twice in this list" };
  }
}

/** Registers these tools on the connector's server. */
export function registerPostingTools({ server, linkTo, clientName = "" }: ToolContext): void {
  server.registerTool(
    "list_postings",
    {
      title: "List postings in Positions and the searches that found them",
      description:
        "What Positions keeps, as its tabs show it: open postings (not dismissed), new ones, saved, applied for, dismissed, the Archive of postings left untouched, and the searches that found them, " +
        "with the posting_id and search_id values the other tools take. Without a view: saved, dismissed and searches. " +
        "The view missed is the dashboard's You may have missed: postings with a good score (at least half of the requirements covered) that were never opened, " +
        "or left untouched and about to move to the Archive or in it already, the best score first; each says why it is there and links to the posting in Positions " +
        "(portal, covers, in_field, sort and profile don't apply to it). " +
        "With a search_id: the postings that search found, numbered, without asking the portals again.",
      inputSchema: z.object({
        view: z.enum(LISTS).optional().describe("Only this list: open, new, saved, applied, dismissed, archive, searches or missed"),
        portal: sourceIdSchema
          .optional()
          .describe(
            "Only postings found on this portal, as Positions' Portal filter, by its id: e.g. JSEARCH, SERPAPI, ADZUNA, FREEHIRE, ARBEITSAGENTUR, CLIENT for what AI clients added, or CAREERS for new jobs on the careers pages followed",
          ),
        covers: z.enum(COVERS).optional().describe("Only postings whose requirements the profile covers this much: any, half, two-thirds or all"),
        in_field: z
          .boolean()
          .optional()
          .describe("Only postings in the user's own field, as Positions' Field filter: a field word in the title, or two in the text. A word match, which can be wrong"),
        sort: z.enum(["fit", "new"]).optional().describe("fit: Best fit, the most requirements covered first (the default); new: the newest found first"),
        profile: profileInput.describe("The profile whose coverage covers and Best fit go by; each posting's best without one"),
        search_id: z.string().min(1).max(100).optional().describe("A search, to list the postings it found instead"),
        from: z.number().int().min(1).optional().describe("Where each list (or the search) starts. Defaults to 1."),
        limit: z.number().int().min(1).max(100).optional().describe("At most this many per list. Defaults to 20."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ view, search_id, from, limit, portal: asked, covers, sort, profile, in_field }) => {
      const take = limit ?? 20;
      const start = (from ?? 1) - 1;
      const portal = asked?.toUpperCase() ?? null;
      const timeZone = await lastKnownTimeZone();
      if (search_id) {
        const search = await loadSearch(search_id, { timeZone });
        if (!search) return failure(SEARCH_GONE);
        return text({
          search_id: search.id,
          searched: describeSearch(search.query, countryName(search.query.country), search.source),
          source: searchSourcesName(
            search.portals.map((entry) => entry.id),
            search.addedBy,
          ),
          problems: portalProblems(search.portals),
          ran: search.ranAt,
          found: search.postings.length,
          more_available: hasMore(search.portals),
          postings: await herGerman().then((german) =>
            search.postings.slice(start, start + take).map((posting, index) => ({ ...postingLine(posting, start + index + 1, german), dismissed: posting.state.dismissed || undefined })),
          ),
          link: linkTo(libraryHref({ found: search.id })),
        });
      }
      const fits = profile ? await profileNamed(profile) : null;
      if (fits && "error" in fits) return failure(fits.error);
      const answer: Record<string, unknown> = {};
      for (const list of view ? [view] : DEFAULT_LISTS) {
        if (list === "searches") {
          const searches = (await listSearches({ timeZone })).flatMap(({ day, searches }) =>
            searches
              .filter((search) => portal === null || search.source === portal)
              .map((search) => ({
                search_id: search.id,
                searched: describeSearch(search.query, countryName(search.query.country), search.source),
                ran: `${day} at ${search.time}`,
                found: search.found,
                source: searchSourcesName([search.source], search.addedBy),
              })),
          );
          answer.searches = { total: searches.length, searches: searches.slice(start, start + take), link: linkTo(libraryHref({ portal })) };
        } else if (list === "missed") {
          // The dashboard's card (missed.ts), in its order: its own rules pick them, not the filters.
          const [missed, german, inField] = await Promise.all([readMissed(), herGerman(), hasFieldProfile()]);
          answer.missed = {
            total: missed.length,
            postings: missed.slice(start, start + take).map(({ posting, missed: entry }) => {
              const { parts, warnings } = missedLine(entry);
              return {
                ...keptLine(posting, german, inField),
                why: [...warnings, ...parts].join(" · "),
                // Whole days before it moves to the Archive; none once it is there.
                days_left: entry.daysLeft ?? undefined,
                link: linkTo(missedHref(entry)),
              };
            }),
            link: linkTo("/"),
          };
        } else {
          const filters: LibraryFilters = {
            ...DEFAULT_FILTERS,
            tab: list === "archive" ? "archive" : "positions",
            show: list === "archive" ? "open" : list,
            portal,
            covers: covers ?? "any",
            fits: fits?.id ?? null,
            sort: sort ?? "fit",
            ...(in_field ? { field: true } : {}),
          };
          const { postings, total } = await libraryPage(filters, start, take);
          const [german, inField] = await Promise.all([herGerman(), hasFieldProfile()]);
          answer[list] = { total, postings: postings.map((posting) => keptLine(posting, german, inField)), link: linkTo(libraryHref(filters)) };
        }
      }
      // The mark is a word match (field-match.ts): said wherever the list is narrowed to it.
      if (in_field) answer.in_field_note = FIELD_WARNING;
      return text(answer);
    },
  );

  server.registerTool(
    "add_found_jobs",
    {
      title: "Add jobs you found",
      description:
        "Adds jobs you found yourself (by searching the web, not with search_jobs) to Positions, as a search of their own marked as found by an AI client and named by you, " +
        "apart from what the portals found. Give what you searched for and each job's title, company, place and link; add its text when you have it. " +
        "Only add real postings you saw, with their own links: never make one up. Nothing is added twice: jobs Dossier already has (in Positions, by link or as the same opening on another site; saved; dismissed; applied to; " +
        "or found by the job agent) are left out and listed as skipped with where each one is, so tell the user. Answers with a search_id and numbers, which list_postings, get_posting, update_postings, " +
        "save_job_scores, score_with_dossier and save_application take like any other search's.",
      inputSchema: z.object({
        client: z.string().trim().max(60).optional().describe("Your own name, e.g. 'Claude Code' or 'Gemini CLI', shown with the search"),
        searched: z
          .object({
            keywords: z.string().trim().min(1).max(200).describe("What you searched for, e.g. 'Financial Analyst'"),
            place: z.string().trim().max(200).default(""),
            country: z
              .string()
              .trim()
              .toLowerCase()
              .regex(/^([a-z]{2})?$/)
              .default("")
              .describe("ISO code, e.g. 'de'"),
            remote_only: z.boolean().default(false),
          })
          .describe("The search you ran"),
        jobs: z.array(foundJob).min(1).max(50),
        add_known: z.boolean().default(false).describe("Also add jobs Dossier already has: only when the user says a skipped one is a different opening"),
      }),
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    async ({ client, searched, jobs, add_known }) => {
      const query = { keywords: searched.keywords, place: searched.place, country: searched.country, radiusKm: DEFAULT_RADIUS_KM, remoteOnly: searched.remote_only, postedWithin: "any" as const };
      const addedBy = (client || clientName).slice(0, 60);
      const { id, skipped } = await addClientSearch({ addedBy, query, postings: jobs.map(postingFromClient), addKnown: add_known });
      const leftOut = skipped.map(({ posting, known }) => ({ title: posting.title, company: posting.company || undefined, url: posting.url, ...skippedWhere(known) }));
      if (!id) {
        return text({
          added: 0,
          skipped: leftOut,
          message: "Dossier already has every one of those jobs, so nothing was added: tell the user where each one is. Pass add_known only when the user says one is a different opening.",
          link: linkTo(libraryHref({ portal: CLIENT_SOURCE })),
        });
      }
      const search = await loadSearch(id, { timeZone: await lastKnownTimeZone() });
      if (!search) return failure("Dossier couldn't keep those jobs. Try again in a moment.");
      const kept = "Added to Positions as a search of its own, marked as found by an AI client.";
      return text({
        search_id: search.id,
        searched: describeSearch(search.query, countryName(search.query.country), search.source),
        source: searchSourcesName([CLIENT_SOURCE], search.addedBy),
        added: search.postings.length,
        postings: await herGerman().then((german) => search.postings.map((posting, index) => ({ ...postingLine(posting, index + 1, german), dismissed: posting.state.dismissed || undefined }))),
        skipped: leftOut.length > 0 ? leftOut : undefined,
        message: leftOut.length > 0 ? `${kept} ${leftOut.length === 1 ? "One job" : `${leftOut.length} jobs`} Dossier already had ${leftOut.length === 1 ? "was" : "were"} left out: see skipped for where each one is.` : kept,
        link: linkTo(libraryHref({ found: search.id })),
      });
    },
  );

  server.registerTool(
    "update_postings",
    {
      title: "Save, dismiss or tidy postings",
      description:
        "Does what the buttons in Positions do, from a search by number or by posting_id, and returns where each one stands: saves, unsaves, dismisses or brings back postings; " +
        "moves them back from the Archive, or removes them from it; shows postings merged as the same job apart again (Not the same job); marks them seen, or with all_seen every new one. " +
        "A dismissed or removed posting stays out of later searches, and is trimmed to what Dossier needs to know it again: bringing a dismissed one back gets its text from the portal when it's read again.",
      inputSchema: z.object({
        search_id: z.string().min(1).max(100).optional().describe("The search the numbered postings are from"),
        changes: z
          .array(
            z.object({
              action: z
                .enum(CHANGES)
                .describe(
                  "save, unsave, dismiss, restore to bring a dismissed posting back, move_back to take one out of the Archive, remove to remove one from the Archive for good, " +
                    "not_same_job to show the postings merged into it (its also_on) on their own again, or seen to mark a new one seen",
                ),
              number: z.number().int().min(1).optional().describe("The posting's number in the search"),
              posting_id: z.string().min(1).max(100).optional().describe("Instead of a number: a posting from list_postings"),
            }),
          )
          .min(1)
          .max(50)
          .optional(),
        all_seen: z.boolean().optional().describe("Mark all as seen: every new posting in Positions, or only those search_id found"),
      }),
      // Dismiss and remove trim a posting's text, which only the portal can give back: no Undo from here.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ search_id, changes = [], all_seen }) => {
      if (changes.length === 0 && !all_seen) return failure("Give the changes to make, or all_seen.");
      const search = search_id ? await loadSearch(search_id) : null;
      if (search_id && !search) return failure(SEARCH_GONE);
      // "Mark all as seen", for what the filters show: the new ones, of the search when there is one.
      const markedSeen = all_seen ? await markAllSeen({ ...DEFAULT_FILTERS, show: "new", found: search_id ?? null }) : undefined;
      // All found first, as each change refers to the posting as it was.
      const postings = await Promise.all(changes.map((change) => postingFor(change, search?.postings ?? [])));
      const missing = changes.flatMap((change, index) => (postings[index] ? [] : [change.posting_id ?? change.number ?? "?"]));
      if (changes.length > 0 && missing.length === changes.length) return failure("None of those postings could be found. Use numbers from the search, or posting_id values from list_postings.");
      // What a change did beyond where the posting stands, and why one did nothing.
      const done = new Map<number, Record<string, unknown>>();
      const notes: string[] = [];
      for (const [index, change] of changes.entries()) {
        const posting = postings[index];
        if (!posting) continue;
        if (!isRowChange(change.action)) {
          await CHANGE[change.action](posting);
          continue;
        }
        const row = await prisma.posting.findUnique({ where: { source_externalId: { source: posting.source, externalId: posting.externalId } }, select: { id: true } });
        const ids = row ? [row.id] : [];
        if (change.action === "move_back") {
          // "Move back" (E22-7): out of the Archive, into Positions again.
          await moveBack(ids);
        } else if (change.action === "remove") {
          // "Remove" (E22-7): out of the Archive for good; only a posting in it.
          if ((await removeArchived(ids)) > 0) done.set(index, { removed: true });
          else notes.push(`${posting.title}: only a posting in the Archive can be removed.`);
        } else if (change.action === "seen") {
          await markSeen(ids);
        } else {
          // "Not the same job" (E22-6): the postings merged into this one show on their own again.
          const count = row ? await splitPosting(row.id) : 0;
          if (count > 0) done.set(index, { shown_apart: count });
          else notes.push(`${posting.title}: it isn't shown as the same job as another.`);
        }
      }
      const states = await postingStates(postings.filter((posting) => posting !== null));
      const updated = changes.flatMap((change, index) => {
        const posting = postings[index];
        const state = posting && states.get(postingKey(posting));
        if (!posting || !state) return [];
        return [{ number: change.number, posting_id: state.postingId ?? undefined, title: posting.title, saved: state.saved, dismissed: state.dismissed, archived: state.archived, new: state.new, ...done.get(index) }];
      });
      const show = changes.every((change) => change.action === "dismiss") ? "dismissed" : changes.every((change) => change.action === "save") ? "saved" : "open";
      const inArchive = changes.length > 0 && changes.every((change) => change.action === "remove");
      return text({
        updated,
        marked_seen: markedSeen,
        not_found: missing.length > 0 ? missing : undefined,
        notes: notes.length > 0 ? notes : undefined,
        link: linkTo(search_id ? libraryHref({ found: search_id }) : libraryHref(inArchive ? { tab: "archive" } : { show })),
      });
    },
  );

  server.registerTool(
    "remove_search",
    {
      title: "Remove a search",
      description: "Removes a search from Positions' Found by list, as Remove there does. What it found stays in Positions.",
      inputSchema: z.object({ search_id: z.string().min(1).max(100) }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ search_id }) => {
      const search = await prisma.postingSearch.findUnique({ where: { id: search_id }, select: { id: true } });
      if (!search) return failure("That search is no longer kept.");
      await removeSearch(search_id);
      return text({ search_id, removed: true, message: "Search removed. What it found stays in Positions.", link: linkTo(libraryHref({})) });
    },
  );

  server.registerTool(
    "score_with_dossier",
    {
      title: "Have Dossier score a posting",
      description:
        "Has Dossier score how well one posting fits a profile, or every profile, as Score in Positions does: how many of its requirements the profile covers, with the scoring model chosen in Settings → Scoring. " +
        "A profile is scored only once the user has chosen the levels it's for. Without a scoring model, score it yourself and save it with save_job_scores. Follow it with check_task.",
      inputSchema: z.object({
        search_id: z.string().min(1).max(100).optional().describe("The search the posting is from"),
        number: z.number().int().min(1).optional().describe("The posting's number in that search"),
        posting_id: z.string().min(1).max(100).optional().describe("Instead: a posting from list_postings, or one Dossier handed over"),
        profile: profileInput.describe("The profile to score it against, as get_profile lists them; the first when left out"),
        all_profiles: z.boolean().optional().describe("Score it against every profile whose levels are chosen, and keep the best"),
      }),
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    async ({ search_id, number, posting_id, profile, all_profiles }) => {
      // Settings → Scoring decides: the AI model, Jev, OpenAI Decisions or OpenRouter, each with its own key (#274).
      const scoring = await loadScoringConfig();
      if (scoring.scorer === "AI" && !(await isAiUsable())) {
        return failure("Dossier has no AI model of its own set up. Score it yourself: get_profile and get_posting, then save_job_scores.");
      }
      const problem = await scoringProblem(scoring);
      if (problem) return failure(problem);
      if (!posting_id && !(search_id && number)) return failure("Give search_id and number, or posting_id.");
      const chosen = all_profiles ? null : await chooseProfile(profile);
      if (chosen && "failure" in chosen) return chosen.failure;
      const profiles = chosen ? chosen.id : "all";
      // As in Positions, scoring waits until a profile's levels are chosen (E24-3).
      const waiting = await scoreLevelsProblem(profiles);
      if (waiting) return failure(`${waiting.message} Ask the user which levels it's for and save them with set_profile_levels, or they choose them in Profile → Jobs it's for: ${linkTo(waiting.href)}`);
      const search = search_id && !posting_id ? await loadSearch(search_id) : null;
      if (search_id && !posting_id && !search) return failure(SEARCH_GONE);
      const posting = await postingFor({ number, posting_id }, search?.postings ?? []);
      if (!posting) return failure(posting_id ? "That posting is no longer in Dossier." : "There's no such posting in that search. Use a number from search_jobs or list_postings.");
      // A second ask follows the scoring under way, as Score does.
      const key = scoreJobKey(posting);
      const [unfinished] = await findUnfinishedJobs(key);
      const taskId = unfinished?.id ?? (await startJob(scorePostingJob, { posting, profiles }, { key }));
      return started(taskId, { title: posting.title, company: posting.company, profile: chosen?.name ?? "all", link: search ? linkTo(libraryHref({ found: search.id })) : undefined });
    },
  );

  server.registerTool(
    "get_search_words",
    {
      title: "Suggested search words",
      description:
        "The search words Positions and the profile editor suggest, worked out from a profile: job titles from the roles, specialties from the headline, and skills, with German words for a profile in Germany, Austria or Switzerland. " +
        "Use one as search_jobs keywords: a portal treats every word as a requirement, so a whole headline finds nothing where \"Financial Analyst\" finds hundreds. " +
        "\"Senior\" is only a guess from about eight years of experience: leave it out when the user doesn't want it.",
      inputSchema: z.object({
        profile: profileInput,
        senior: z.boolean().optional().describe("Offer \"Senior\" with the latest title when the experience adds up to enough (default true)"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ profile, senior }) => {
      const chosen = await chooseProfile(profile);
      if ("failure" in chosen) return chosen.failure;
      const suggested = searchWords(await loadProfile(chosen.id), new Date(), { senior: senior ?? true });
      const link = linkTo(`/profile?profile=${chosen.id}`);
      if (suggested.groups.length === 0) {
        return text({
          profile: chosen.name,
          groups: [],
          message: "The profile has no roles, headline or skills to suggest words from yet. Fill them in on Profile, or search with the words the user gives.",
          link,
        });
      }
      return text({
        profile: chosen.name,
        german: suggested.german,
        senior_years: suggested.seniorYears ?? undefined,
        best: searchChips(suggested),
        groups: suggested.groups.map((group) => ({ title: group.title, words: group.words.map((word) => ({ text: word.text, language: word.language, why: word.why })) })),
        link,
      });
    },
  );
}
