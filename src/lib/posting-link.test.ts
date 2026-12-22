import { describe, expect, it, vi } from "vitest";

import type { Extracted } from "@/lib/application-data";
import type { FetchedPage } from "@/lib/posting-fetch";

import { factsFromLink, fillFromLink, linkedInFacts, linkedInJobId } from "./posting-link";

// LinkedIn's public page for a job, cut down to what's read from it.
const LINKEDIN_PAGE = `<section class="top-card-layout"><div class="top-card-layout__card">
  <h2 class="top-card-layout__title font-sans topcard__title">Regulatory Reporting Specialist</h2>
  <h4 class="top-card-layout__second-subline"><div class="topcard__flavor-row">
    <span class="topcard__flavor">
      <a class="topcard__org-name-link topcard__flavor--black-link" href="https://de.linkedin.com/company/northwind">
        Northwind Bank
      </a>
    </span>
    <span class="topcard__flavor topcard__flavor--bullet">Hamburg, Germany</span>
  </div></h4>
</div></section>`;

const JOB_PAGE = `<html><head><script type="application/ld+json">${JSON.stringify({
  "@type": "JobPosting",
  title: "Financial Accountant",
  hiringOrganization: { "@type": "Organization", name: "Ledgerly GmbH" },
  jobLocation: { "@type": "Place", address: { addressLocality: "Berlin" } },
  description: "Books and invoices.",
})}</script></head><body></body></html>`;

const page = (html: string): FetchedPage => ({ ok: true, html, url: "https://example.test/" });
const refused: FetchedPage = { ok: false, error: "The job site answered with an error (429).", status: 429 };

const nothing: Extracted = { title: null, company: null, role: null, location: null, mode: null, salary: null, deadline: null, requirements: [], asksForReferences: false, language: "German" };

describe("linkedInJobId", () => {
  it("finds the job's number in a search with a job open and on a job's own page", () => {
    expect(linkedInJobId("https://www.linkedin.com/jobs/search-results/?currentJobId=4488954107&keywords=reporting&trackingId=abc")).toBe("4488954107");
    expect(linkedInJobId("https://www.linkedin.com/jobs/view/4488954107/")).toBe("4488954107");
    expect(linkedInJobId("https://de.linkedin.com/jobs/view/regulatory-reporting-specialist-at-northwind-4488954107?refId=x")).toBe("4488954107");
  });

  it("is null for a LinkedIn link that names no job, and for other sites", () => {
    expect(linkedInJobId("https://www.linkedin.com/jobs/search-results/?keywords=reporting")).toBeNull();
    expect(linkedInJobId("https://www.linkedin.com/company/northwind")).toBeNull();
    expect(linkedInJobId("https://notlinkedin.com/jobs/view/4488954107")).toBeNull();
    expect(linkedInJobId("https://www.stepstone.de/jobs--Accountant-Berlin-Ledgerly--14866456-inline.html")).toBeNull();
    expect(linkedInJobId("not a link")).toBeNull();
  });
});

describe("linkedInFacts", () => {
  it("reads the employer, the position and the city", () => {
    expect(linkedInFacts(LINKEDIN_PAGE)).toEqual({ company: "Northwind Bank", role: "Regulatory Reporting Specialist", location: "Hamburg" });
  });

  it("is null for a page without them, such as a sign-in wall", () => {
    expect(linkedInFacts("<html><body><h1>Sign in</h1></body></html>")).toBeNull();
  });
});

describe("factsFromLink", () => {
  it("asks LinkedIn's public page for the job, without the link's tracking", async () => {
    const fetch = vi.fn(async () => page(LINKEDIN_PAGE));
    expect(await factsFromLink("https://www.linkedin.com/jobs/search-results/?currentJobId=4488954107&refId=abc&trackingId=def", { fetch })).toEqual({
      company: "Northwind Bank",
      role: "Regulatory Reporting Specialist",
      location: "Hamburg",
    });
    expect(fetch).toHaveBeenCalledExactlyOnceWith("https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/4488954107");
  });

  it("reads another site's JobPosting data from the page itself", async () => {
    const fetch = vi.fn(async () => page(JOB_PAGE));
    expect(await factsFromLink("https://careers.ledgerly.example/jobs/42", { fetch })).toEqual({ company: "Ledgerly GmbH", role: "Financial Accountant", location: "Berlin" });
    expect(fetch).toHaveBeenCalledExactlyOnceWith("https://careers.ledgerly.example/jobs/42");
  });

  it("says nothing when the site refuses, the page names no job, or a LinkedIn link names none", async () => {
    expect(await factsFromLink("https://www.stepstone.de/jobs--x--1-inline.html", { fetch: async () => refused })).toBeNull();
    expect(await factsFromLink("https://careers.ledgerly.example/", { fetch: async () => page("<html><body>Careers</body></html>") })).toBeNull();
    const fetch = vi.fn(async () => page(LINKEDIN_PAGE));
    expect(await factsFromLink("https://www.linkedin.com/jobs/search-results/?keywords=reporting", { fetch })).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("fillFromLink", () => {
  const facts = { company: "Northwind Bank", role: "Regulatory Reporting Specialist", location: "Hamburg" };

  it("fills in what the posting left out, and the title that follows", async () => {
    expect(await fillFromLink(nothing, "https://example.test/job", async () => facts)).toMatchObject({
      company: "Northwind Bank",
      role: "Regulatory Reporting Specialist",
      location: "Hamburg",
      title: "Regulatory Reporting Specialist · Northwind Bank",
      language: "German",
    });
  });

  it("keeps what the posting says: the link only fills gaps", async () => {
    const read = { ...nothing, role: "Meldewesen-Spezialist (m/w/d)", location: "Frankfurt" };
    expect(await fillFromLink(read, "https://example.test/job", async () => facts)).toMatchObject({
      company: "Northwind Bank",
      role: "Meldewesen-Spezialist (m/w/d)",
      location: "Frankfurt",
      title: "Meldewesen-Spezialist (m/w/d) · Northwind Bank",
    });
  });

  it("doesn't ask the link when the posting names both, or when there is no link", async () => {
    const lookup = vi.fn(async () => facts);
    const read = { ...nothing, company: "Ledgerly", role: "Designer", title: "Designer · Ledgerly" };
    expect(await fillFromLink(read, "https://example.test/job", lookup)).toBe(read);
    expect(await fillFromLink(nothing, undefined, lookup)).toBe(nothing);
    expect(lookup).not.toHaveBeenCalled();
  });

  it("changes nothing when the link can't be read", async () => {
    expect(await fillFromLink(nothing, "https://example.test/job", async () => null)).toBe(nothing);
    expect(
      await fillFromLink(nothing, "https://example.test/job", async () => {
        throw new Error("offline");
      }),
    ).toBe(nothing);
  });
});
