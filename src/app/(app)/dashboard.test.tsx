import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { DashboardFigures } from "@/lib/dashboard";

import type { MissedPosting } from "@/lib/missed";
import type { TodayItem } from "@/lib/today";

import { prepareFieldPosting, rememberQuietDays, rememberWeeklyTarget } from "./actions";
import { prepareAgentDraft } from "./agent/actions";
import { Dashboard } from "./dashboard";

const router = vi.hoisted(() => ({ replace: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router, usePathname: () => null, useSearchParams: () => new URLSearchParams() }));
vi.mock("./actions", () => ({
  rememberDashboardPeriod: vi.fn(),
  rememberQuietDays: vi.fn(async () => ({ ok: true, data: null })),
  rememberWeeklyTarget: vi.fn(async () => ({ ok: true, data: null })),
  prepareFieldPosting: vi.fn(async () => ({ ok: true, data: { jobId: "job-2", applicationId: null } })),
  dismissMissedPosting: vi.fn(),
  restoreMissedPosting: vi.fn(),
}));
vi.mock("./agent/actions", () => ({ prepareAgentDraft: vi.fn(async () => ({ ok: true, data: { jobId: "job-1", applicationId: null } })) }));
vi.mock("@/hooks/use-job", () => ({ useJob: () => ({ step: "Writing your cover letter" }) }));
vi.mock("@/components/toast", () => ({ toast: vi.fn(), toastResult: (result: unknown) => result }));

const figures: DashboardFigures = {
  total: 9,
  byStatus: { DRAFT: 2, SENT: 2, SCREENING: 1, INTERVIEW: 1, OFFER: 1, ACCEPTED: 0, REJECTED: 1, DECLINED: 1 },
  funnel: [
    { stage: "SENT", count: 7, conversion: null, stopped: { open: 2, rejected: 0, declined: 0, archived: 0 } },
    { stage: "SCREENING", count: 5, conversion: 71, stopped: { open: 1, rejected: 1, declined: 0, archived: 0 } },
    { stage: "INTERVIEW", count: 3, conversion: 60, stopped: { open: 1, rejected: 0, declined: 0, archived: 0 } },
    { stage: "OFFER", count: 2, conversion: 67, stopped: { open: 1, rejected: 0, declined: 1, archived: 0 } },
    { stage: "ACCEPTED", count: 0, conversion: 0, stopped: { open: 0, rejected: 0, declined: 0, archived: 0 } },
  ],
  sent: 7,
  heardBack: 5,
  heardBackPercent: 71,
  reachedInterview: 3,
  needsYou: [
    { id: "brightline", company: "Brightline Transit", role: "Senior Service Designer", status: "DRAFT", reason: "Still a draft.", due: "apply by Thu 1 Oct", soon: true, action: "Finish draft" },
    { id: "oaken", company: "Oaken Studio", role: "Design Systems Lead", status: "OFFER", reason: "An offer is waiting on your decision.", due: null, soon: false, action: "Review offer" },
  ],
  weeks: [],
  overall: { sent: 7, heardBack: 5 },
};
const props = { figures, firstName: "Jane", period: "afternoon" as const, empty: false };

afterEach(() => vi.useRealTimers());

describe("the dashboard (E9-7)", () => {
  it("dates the day, greets by the local time and says what needs you this week (E28-1)", () => {
    vi.useFakeTimers({ now: new Date(2026, 8, 28, 9), toFake: ["Date"] });
    render(<Dashboard {...props} today="Monday, 28 September" />);
    expect(screen.getByText("Monday, 28 September")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "Good morning, Jane" })).toBeInTheDocument();
    // One of the two items is due this week.
    expect(screen.getByText(/^7 sent, 5 heard back\./)).toHaveTextContent("7 sent, 5 heard back. 1 thing needs you this week.");
    expect(screen.getByText("1 thing needs you this week.").tagName).toBe("STRONG");
    // The sidebar's is the only one in a page bar (E27-7).
    expect(screen.queryByRole("link", { name: "+ New application" })).not.toBeInTheDocument();
    expect(document.cookie).toMatch(/dossier-tz=/);
  });

  it("puts today's note at the very top, unless it's hidden for today (E28-6)", () => {
    const { rerender } = render(<Dashboard {...props} note={{ text: "Rest is part of the work.", rewritesLeft: 3 }} />);
    const note = screen.getByRole("region", { name: "Today's note" });
    expect(note.compareDocumentPosition(screen.getByRole("heading", { level: 1 })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    rerender(<Dashboard {...props} note="hidden" />);
    expect(screen.queryByRole("region", { name: "Today's note" })).not.toBeInTheDocument();
  });

  it("encourages before anything was sent, and says when nothing needs you", () => {
    const { rerender } = render(<Dashboard {...props} figures={{ ...figures, overall: { sent: 0, heardBack: 0 }, needsYou: [] }} />);
    expect(screen.getByText(/^Nothing sent yet\./)).toHaveTextContent("Nothing sent yet. Nothing needs you this week.");
    rerender(<Dashboard {...props} empty figures={{ ...figures, overall: { sent: 0, heardBack: 0 }, needsYou: [] }} />);
    expect(screen.getByText(/^Nothing sent yet\./)).toHaveTextContent("Nothing sent yet. Your first application is only a paste away.");
  });

  it("scopes only the left zone by the period; the header and this week stay (E28-1)", () => {
    render(<Dashboard {...props} range="30d" figures={{ ...figures, sent: 2, heardBack: 1 }} week={{ target: 0, sent: 0, daysLeft: 3, streak: 0, weeks: [] }} />);
    // The header counts all time.
    expect(screen.getByText(/^7 sent, 5 heard back\./)).toBeInTheDocument();
    const search = screen.getByRole("region", { name: "Your search so far" });
    expect(within(search).getByRole("radiogroup", { name: "Period" })).toBeInTheDocument();
    expect(within(search).getByRole("radio", { name: "Last 30 days" })).toBeChecked();
    expect(within(search).getByRole("region", { name: "Your funnel" })).toBeInTheDocument();
    const week = screen.getByRole("region", { name: "This week · not affected by the period" });
    expect(within(week).getByRole("region", { name: "This week" })).toBeInTheDocument();
    // Do today is about now: above both zones, outside the period.
    expect(search.contains(screen.getByRole("region", { name: "Do today" }))).toBe(false);
  });

  it("shows the funnel with its figures and notes, in words", () => {
    render(<Dashboard {...props} />);
    const funnel = screen.getByRole("region", { name: "Your funnel" });
    expect(within(funnel).getAllByRole("definition").map((value) => value.textContent)).toEqual(["7", "71%", "3", "2"]);
    expect(within(funnel).getByText("offers")).toBeInTheDocument();
    expect(within(funnel).getAllByRole("listitem").map((step) => step.textContent)).toEqual([
      "Sent7Everything you've sent",
      "Screening571% of sent",
      "Interview360% of screening",
      "Offer267% of interview",
      "Accepted0None yet",
    ]);
  });

  it("leaves out Where things stand, which repeated the sidebar's counts (jobauto fork)", () => {
    render(<Dashboard {...props} />);
    expect(screen.queryByRole("region", { name: "Where things stand" })).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Week by week" })).toBeInTheDocument();
  });

  it("lists what needs you in Do today, each row's button opening its application (E28-4)", () => {
    render(<Dashboard {...props} />);
    const needs = screen.getByRole("region", { name: "Do today" });
    const [draft, offer] = within(needs).getAllByRole("listitem");
    expect(draft).toHaveTextContent("Brightline Transit · Senior Service DesignerStill a draft. · apply by Thu 1 Oct");
    expect(within(draft).getByText("apply by Thu 1 Oct")).toHaveClass("text-warning");
    expect(within(draft).getByRole("link", { name: "Finish draft for Brightline Transit, Senior Service Designer" })).toHaveAttribute("href", "/applications/brightline");
    expect(within(offer).getByRole("link", { name: /^Review offer/ })).toHaveAttribute("href", "/applications/oaken");
    expect(offer).not.toHaveTextContent(" · null");
  });

  it("opens a reply on the Conversation tab", () => {
    const reply = { id: "meridian", company: "Meridian Bank", role: "Product Designer", status: "SENT" as const, reason: "A reply is waiting: Invites you to a call.", due: null, soon: true, action: "Answer" as const, tab: "conversation" as const };
    render(<Dashboard {...props} figures={{ ...figures, needsYou: [reply] }} />);
    expect(screen.getByRole("link", { name: /^Answer/ })).toHaveAttribute("href", "/applications/meridian?tab=conversation");
  });

  it("shows six rows, then the rest on Show all", async () => {
    const many = Array.from({ length: 8 }, (_, index) => ({ ...figures.needsYou[1], id: `offer-${index}`, company: `Company ${index}` }));
    render(<Dashboard {...props} figures={{ ...figures, needsYou: many }} />);
    const needs = screen.getByRole("region", { name: "Do today" });
    expect(within(needs).getAllByRole("listitem")).toHaveLength(6);
    await userEvent.click(within(needs).getByRole("button", { name: "Show all 8" }));
    expect(within(needs).getAllByRole("listitem")).toHaveLength(8);
    await userEvent.click(within(needs).getByRole("button", { name: "Show fewer" }));
    expect(within(needs).getAllByRole("listitem")).toHaveLength(6);
  });

  it("sets how long without news before a follow-up is suggested (E9-9)", async () => {
    const user = userEvent.setup();
    render(<Dashboard {...props} quietDays={7} />);
    const threshold = within(screen.getByRole("region", { name: "Do today" })).getByLabelText("Suggest a follow-up after");
    expect(threshold).toHaveValue("7");
    expect(within(threshold).getAllByRole("option").map((option) => option.textContent)).toEqual([
      "3 days",
      "5 days",
      "7 days",
      "10 days",
      "14 days",
      "21 days",
      "30 days",
    ]);
    await user.selectOptions(threshold, "14");
    expect(rememberQuietDays).toHaveBeenCalledWith({ days: 14 });
    await waitFor(() => expect(router.refresh).toHaveBeenCalled());
  });

  it("keeps a threshold that isn't one of the choices", () => {
    render(<Dashboard {...props} quietDays={8} />);
    expect(screen.getByLabelText("Suggest a follow-up after")).toHaveValue("8");
  });

  it("is all caught up when nothing needs you, with where to find more", () => {
    render(<Dashboard {...props} figures={{ ...figures, needsYou: [] }} todaysThree={[]} />);
    const card = screen.getByRole("region", { name: "Do today" });
    expect(card).toHaveTextContent(/All caught up/);
    expect(within(card).getByRole("link", { name: "Open the job agent" })).toHaveAttribute("href", "/agent");
    expect(within(card).getByRole("link", { name: "Open Positions" })).toHaveAttribute("href", "/jobs");
  });

  it("welcomes a new user", () => {
    render(<Dashboard {...props} empty figures={{ ...figures, sent: 0 }} />);
    expect(screen.getByRole("heading", { name: "Welcome to Dossier" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Fill in your profile" })).toHaveAttribute("href", "/profile");
    expect(screen.queryByRole("region", { name: "Your funnel" })).not.toBeInTheDocument();
  });

  it("shows the calendar after the cards, outside the time filter (E15-6)", () => {
    const calendar = <section aria-label="Calendar" />;
    const { rerender } = render(<Dashboard {...props} calendar={calendar} />);
    const region = screen.getByRole("region", { name: "Calendar" });
    expect(screen.getByRole("region", { name: "Do today" }).compareDocumentPosition(region) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Not among the cards, which dim while another period loads.
    expect(screen.getByRole("region", { name: "Your funnel" }).parentElement!.contains(region)).toBe(false);
    // A new user has the calendar too.
    rerender(<Dashboard {...props} empty calendar={calendar} />);
    expect(screen.getByRole("region", { name: "Calendar" })).toBeInTheDocument();
  });

  it("leaves the this-week zone out when it has neither the target nor a calendar to show (jobauto fork)", () => {
    render(<Dashboard {...props} />);
    expect(screen.queryByRole("region", { name: "This week · not affected by the period" })).not.toBeInTheDocument();
  });
});

describe("Do today (jobauto fork)", () => {
  const three: TodayItem[] = [
    // The same draft Needs you lists: once only.
    { kind: "finish", applicationId: "brightline", title: "Senior Service Designer", company: "Brightline Transit" },
    { kind: "review", applicationId: "a2", title: "Regulatory Reporting Analyst", company: "Berenberg", coverage: { hit: 5, total: 6, mustMissing: 0 } },
    { kind: "prepare", candidateId: "c1", title: "Middle Office Specialist", company: "Warburg", coverage: { hit: 4, total: 6, mustMissing: 1 }, url: "https://jobs.example/1", jobId: null },
  ];

  it("is one list at the top, Needs you and Today's three together, each thing once", () => {
    render(<Dashboard {...props} todaysThree={three} />);
    expect(screen.queryByRole("region", { name: "Needs you" })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Today's three" })).not.toBeInTheDocument();
    const card = screen.getByRole("region", { name: "Do today" });
    expect(card.compareDocumentPosition(screen.getByRole("region", { name: "Your search so far" })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const rows = within(card).getAllByRole("listitem");
    expect(rows.map((row) => row.textContent?.split("·")[0].trim())).toEqual(["Brightline Transit", "Oaken Studio", "Berenberg", "Warburg"]);
    expect(within(card).getAllByRole("link", { name: /Brightline Transit/ })).toHaveLength(1);
    expect(within(rows[2]).getByRole("link", { name: "Review for Berenberg, Regulatory Reporting Analyst" })).toHaveAttribute("href", "/applications/a2");
    expect(rows[2]).toHaveTextContent("The agent's draft: read it and send it · 5 of 6 requirements covered");
  });

  it("counts the agent's draft in the greeting, with what's due", () => {
    render(<Dashboard {...props} todaysThree={three} />);
    expect(screen.getByText(/^7 sent, 5 heard back\./)).toHaveTextContent("7 sent, 5 heard back. 1 thing needs you this week, and 1 draft is waiting.");
  });

  it("says an undated draft is waiting rather than that nothing needs you (the audit's case)", () => {
    const draft = { id: "northwind", company: "Northwind Capital GmbH", role: "Analyst", status: "DRAFT" as const, reason: "Still a draft. Ready when you are.", due: null, soon: false, action: "Finish draft" as const };
    render(<Dashboard {...props} figures={{ ...figures, needsYou: [draft] }} todaysThree={[{ kind: "finish", applicationId: "northwind", title: "Analyst", company: "Northwind Capital GmbH" }]} />);
    expect(screen.getByText(/^7 sent, 5 heard back\./)).toHaveTextContent("7 sent, 5 heard back. 1 draft is waiting for you.");
    expect(within(screen.getByRole("region", { name: "Do today" })).getAllByRole("listitem")).toHaveLength(1);
  });

  it("prepares a strong match in one click", async () => {
    const user = userEvent.setup();
    render(<Dashboard {...props} todaysThree={three} />);
    const card = screen.getByRole("region", { name: "Do today" });
    await user.click(within(card).getByRole("button", { name: "Prepare" }));
    expect(prepareAgentDraft).toHaveBeenCalledWith({ candidateId: "c1" });
    expect(await within(card).findByRole("button", { name: "Writing…" })).toBeInTheDocument();
    expect(within(card).getByRole("status")).toHaveTextContent("Writing your cover letter");
  });

  it("links to Call prep's general practice", () => {
    render(<Dashboard {...props} />);
    expect(within(screen.getByRole("region", { name: "Do today" })).getByRole("link", { name: "Practise a first call" })).toHaveAttribute("href", "/call-prep");
  });
});

describe("Her own field (jobauto fork, Niche first)", () => {
  const unscored = { hit: 0, total: 0, mustMissing: 0 };
  const picks: TodayItem[] = [
    { kind: "field", postingId: "p1", title: "Transaction Reporting Analyst", company: "Northwind Clearing", coverage: unscored, url: "https://jobs.example/p1", jobId: null, stale: false },
    { kind: "field", postingId: "p2", title: "Meldewesen Referent", company: "Ledgerly Bank", coverage: { hit: 4, total: 6, mustMissing: 0 }, url: "", jobId: null, stale: true },
  ];

  it("lists a posting in her field as a word match to read first, with Prepare and its posting", async () => {
    const user = userEvent.setup();
    render(<Dashboard {...props} figures={{ ...figures, needsYou: [] }} todaysThree={picks} />);
    const rows = within(screen.getByRole("region", { name: "Do today" })).getAllByRole("listitem");
    expect(rows[0]).toHaveTextContent("Northwind Clearing · Transaction Reporting Analyst");
    expect(rows[0]).toHaveTextContent("In your field (word match): read the posting, then prepare it");
    expect(rows[0]).not.toHaveTextContent("Check it is still open");
    expect(within(rows[0]).getByRole("link", { name: "Posting" })).toHaveAttribute("href", "https://jobs.example/p1");
    // Scored, and old: no longer only a word match, and to be checked first.
    expect(rows[1]).toHaveTextContent("In your field: read the posting, then prepare it · 4 of 6 requirements covered · Check it is still open");
    await user.click(within(rows[0]).getByRole("button", { name: "Prepare" }));
    expect(prepareFieldPosting).toHaveBeenCalledWith({ postingId: "p1" });
    expect(prepareAgentDraft).not.toHaveBeenCalled();
  });

  it("says how the week went in her field, that a word match can be wrong, and links to them", () => {
    const { rerender } = render(<Dashboard {...props} field={{ found: 6, applied: 1 }} />);
    const line = screen.getByText(/^In your field this week:/);
    expect(line).toHaveTextContent("In your field this week: 6 found by word match, 1 applied. Word matches can be wrong, so read the posting before you apply.");
    expect(within(line).getByRole("link", { name: "Show all in your field" })).toHaveAttribute("href", "/jobs?sort=new&field=1");
    // No profile in the field: no line.
    rerender(<Dashboard {...props} field={null} />);
    expect(screen.queryByText(/^In your field this week:/)).not.toBeInTheDocument();
  });
});

describe("You may have missed (jobauto fork)", () => {
  const missed = (id: string, extra: Partial<MissedPosting> = {}): MissedPosting => ({
    postingId: id,
    key: `JSEARCH:${id}`,
    candidateId: null,
    title: "EMIR Analyst",
    company: `Employer ${id}`,
    coverage: { hit: 0, total: 0, mustMissing: 0 },
    inField: true,
    why: "unopened",
    opened: false,
    daysLeft: 20,
    foundDays: 6,
    archivedDays: null,
    foundAgain: false,
    searches: 1,
    stale: false,
    jobId: null,
    ...extra,
  });

  it("lists them under Do today, across both zones, and only while there are some", () => {
    const { rerender } = render(<Dashboard {...props} missed={[missed("a"), missed("b")]} />);
    const card = screen.getByRole("region", { name: "You may have missed" });
    expect(card).toHaveClass("col-span-full");
    expect(within(card).getAllByRole("listitem")).toHaveLength(2);
    expect(screen.getByRole("region", { name: "Do today" }).compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    rerender(<Dashboard {...props} missed={[]} />);
    expect(screen.queryByRole("region", { name: "You may have missed" })).not.toBeInTheDocument();
    rerender(<Dashboard {...props} />);
    expect(screen.queryByRole("region", { name: "You may have missed" })).not.toBeInTheDocument();
  });

  it("leaves out a posting Do today lists already", () => {
    const three: TodayItem[] = [{ kind: "field", postingId: "a", title: "EMIR Analyst", company: "Employer a", coverage: { hit: 0, total: 0, mustMissing: 0 }, url: "https://jobs.example/a", jobId: null, stale: false }];
    render(<Dashboard {...props} todaysThree={three} missed={[missed("a"), missed("b")]} />);
    const card = screen.getByRole("region", { name: "You may have missed" });
    expect(within(card).getAllByRole("listitem")).toHaveLength(1);
    expect(card).toHaveTextContent("Employer b");
    expect(within(screen.getByRole("region", { name: "Do today" })).getByText("Employer a")).toBeInTheDocument();
  });
});

describe("This week and What's working (jobauto fork)", () => {
  const weeks = Array.from({ length: 8 }, (_, index) => ({ start: `2026-09-${String(index + 1).padStart(2, "0")}`, sent: index, met: index >= 5 }));

  it("shows this week against the target, the streak, and changes the target", async () => {
    render(<Dashboard {...props} week={{ target: 8, sent: 5, daysLeft: 3, streak: 2, weeks }} />);
    const card = screen.getByRole("region", { name: "This week" });
    expect(card).toHaveTextContent("5of 8 sent · 3 to go, 3 days left");
    expect(card).toHaveTextContent("2 weeks in a row");
    expect(within(card).getByRole("progressbar", { name: "This week's target" })).toHaveAttribute("aria-valuenow", "5");
    await userEvent.selectOptions(within(card).getByLabelText("Aim for"), "10");
    await waitFor(() => expect(rememberWeeklyTarget).toHaveBeenCalledWith({ target: 10 }));
  });

  it("shows how often each kind of application moved on, once about 10 are sent", () => {
    const working = {
      sent: 12,
      replies: 2,
      early: true,
      groups: [{ id: "found", title: "Where you found it", rows: [{ label: "Careers pages", sent: 3, replies: 2, rejections: 0, rate: 67 }, { label: "JSearch", sent: 3, replies: 0, rejections: 1, rate: 0 }] }],
    };
    render(<Dashboard {...props} working={working} />);
    const card = screen.getByRole("region", { name: "What's working" });
    expect(card).toHaveTextContent("Of 12 sent, 2 moved on to a screening or further. With fewer than 20 sent, the differences below are hints, not answers yet.");
    expect(within(card).getByRole("row", { name: "Careers pages 3 sent 2 moved on 67%" })).toBeInTheDocument();
    expect(card).toHaveTextContent("Careers pages gets the most answers so far.");
  });

  it("leaves What's working out until about 10 are sent (jobauto fork)", () => {
    const { rerender } = render(<Dashboard {...props} working={{ sent: 0, replies: 0, early: true, groups: [] }} />);
    expect(screen.queryByRole("region", { name: "What's working" })).not.toBeInTheDocument();
    rerender(<Dashboard {...props} working={{ sent: 9, replies: 1, early: true, groups: [] }} />);
    expect(screen.queryByRole("region", { name: "What's working" })).not.toBeInTheDocument();
    rerender(<Dashboard {...props} working={{ sent: 10, replies: 1, early: true, groups: [] }} />);
    expect(screen.getByRole("region", { name: "What's working" })).toBeInTheDocument();
  });

  it("shows This week before the first application, so Start here's target step has its control", () => {
    render(<Dashboard {...props} empty figures={{ ...figures, sent: 0 }} week={{ target: 0, sent: 0, daysLeft: 3, streak: 0, weeks }} />);
    expect(screen.getByLabelText("Aim for")).toHaveAttribute("id", "weekly-target");
  });
});

describe("Experiment, removed (jobauto fork)", () => {
  it("has no A/B experiment card", () => {
    render(<Dashboard {...props} />);
    expect(screen.queryByRole("region", { name: /^Experiment/ })).not.toBeInTheDocument();
  });
});

describe("Dashboard while scoring is off (jobauto fork)", () => {
  const scoringOff = {
    title: "Scoring is off: choose the levels your profile is for.",
    body: "Until then no posting gets a score: Best fit can't sort, How you fit doesn't run, and the job agent and strong-match alerts wait.",
    reason: "Choose the levels your profile is for. Nothing is scored until you do.",
    href: "/profile?section=target&profile=p1",
    profileId: "p1",
    canGuess: false,
  };

  it("says so first, across both zones, until the levels are chosen", () => {
    const { rerender } = render(<Dashboard {...props} scoringOff={scoringOff} />);
    const notice = screen.getByRole("region", { name: "Scoring is off" });
    expect(notice).toHaveTextContent("Scoring is off: choose the levels your profile is for.");
    expect(notice).toHaveClass("col-span-full");
    expect(within(notice).getByRole("link", { name: "Choose levels" })).toHaveAttribute("href", "/profile?section=target&profile=p1");
    rerender(<Dashboard {...props} scoringOff={null} />);
    expect(screen.queryByRole("region", { name: "Scoring is off" })).not.toBeInTheDocument();
  });
});
