import "server-only";

import { parse } from "node-html-parser";

import type { Extracted } from "@/lib/application-data";
import { fetchHtml, jobPostingFacts, type FetchedPage } from "@/lib/posting-fetch";

// Who a posting is from, read from its link (jobauto fork). Text pasted
// from a job board is often the description alone: the employer's name is
// elsewhere on the page. Without it an application has no company, and the
// inbox check, which knows an employer's mail by that name, can never link
// an answer to it. So when the reading finds no company or role, the link is
// asked: LinkedIn by the job's number, any other site by the JobPosting data
// its page carries for search engines.

/** What a link says about a posting; "" for what it doesn't. */
export type LinkFacts = { company: string; role: string; location: string };

const TIMEOUT_MS = 6_000;

/**
 * LinkedIn's number for a job, from any of its links: a job's own page
 * (/jobs/view/4488954107, with or without the words before the number) or a
 * search with a job open (?currentJobId=4488954107). Null for other sites
 * and for LinkedIn links that name no job.
 */
export function linkedInJobId(link: string): string | null {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return null;
  }
  if (!/(^|\.)linkedin\.com$/i.test(url.hostname)) return null;
  const open = url.searchParams.get("currentJobId");
  if (open && /^\d{6,20}$/.test(open)) return open;
  return /\/jobs\/view\/(?:[^/]*-)?(\d{6,20})\/?$/.exec(url.pathname)?.[1] ?? null;
}

const isLinkedIn = (link: string) => {
  try {
    return /(^|\.)linkedin\.com$/i.test(new URL(link).hostname);
  } catch {
    return false;
  }
};

/** The job's public page on LinkedIn, which needs no sign-in and carries none of the link's tracking. */
const linkedInPage = (jobId: string) => `https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/${jobId}`;

/** The employer, position and city from LinkedIn's public page for a job. */
export function linkedInFacts(html: string): LinkFacts | null {
  const root = parse(html);
  const text = (selector: string) => root.querySelector(selector)?.text.replace(/\s+/g, " ").trim() ?? "";
  const company = text(".topcard__org-name-link") || text(".topcard__flavor");
  const role = text(".topcard__title") || text(".top-card-layout__title");
  // "Hamburg, Germany": the city only, as the reading gives a location.
  const location = text(".topcard__flavor--bullet").split(",")[0].trim();
  return company || role ? { company, role, location } : null;
}

/**
 * What the posting's link says about it, or null when it says nothing:
 * the site can't be reached, refuses, or names no employer. `fetch` is for tests.
 */
export async function factsFromLink(link: string, { fetch = (url: string) => fetchHtml(url, { timeoutMs: TIMEOUT_MS }) }: { fetch?: (url: string) => Promise<FetchedPage> } = {}): Promise<LinkFacts | null> {
  const jobId = linkedInJobId(link);
  // A LinkedIn link that names no job is a search or a sign-in page: nothing to read.
  if (!jobId && isLinkedIn(link)) return null;
  const page = await fetch(jobId ? linkedInPage(jobId) : link);
  if (!page.ok) return null;
  return jobId ? linkedInFacts(page.html) : jobPostingFacts(page.html);
}

/**
 * The reading with the company, role and location it left out filled in
 * from the posting's link, and the title that follows from them. What the
 * posting itself says always stands; a link that can't be read changes nothing.
 */
export async function fillFromLink(extracted: Extracted, link: string | undefined, lookup: (link: string) => Promise<LinkFacts | null> = factsFromLink): Promise<Extracted> {
  if (!link || (extracted.company && extracted.role)) return extracted;
  const facts = await lookup(link).catch(() => null);
  if (!facts) return extracted;
  const company = extracted.company || facts.company || null;
  const role = extracted.role || facts.role || null;
  return {
    ...extracted,
    company,
    role,
    location: extracted.location || facts.location || null,
    title: extracted.title || (role && company ? `${role} · ${company}` : null),
  };
}
