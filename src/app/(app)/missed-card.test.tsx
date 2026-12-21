import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { toast } from "@/components/toast";
import type { MissedPosting } from "@/lib/missed";

import { dismissMissedPosting, prepareFieldPosting, restoreMissedPosting } from "./actions";
import { MissedCard } from "./missed-card";

// You may have missed (jobauto fork), with made-up postings.

const router = vi.hoisted(() => ({ replace: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));
const before = { seenAt: null, archivedAt: "2026-12-11T10:00:00.000Z", description: "The whole ad.", complete: true };
vi.mock("./actions", () => ({
  prepareFieldPosting: vi.fn(async () => ({ ok: true, data: { jobId: "job-1", applicationId: null } })),
  dismissMissedPosting: vi.fn(async () => ({ ok: true, data: { seenAt: null, archivedAt: "2026-12-11T10:00:00.000Z", description: "The whole ad.", complete: true } })),
  restoreMissedPosting: vi.fn(async () => ({ ok: true, data: null })),
}));
vi.mock("./agent/actions", () => ({ prepareAgentDraft: vi.fn() }));
vi.mock("@/hooks/use-job", () => ({ useJob: () => ({ step: "Reading the posting" }) }));
vi.mock("@/components/toast", () => ({ toast: vi.fn(), toastResult: (result: unknown) => result }));

const posting = (id: string, extra: Partial<MissedPosting> = {}): MissedPosting => ({
  postingId: id,
  key: `JSEARCH:${id}`,
  candidateId: null,
  title: "Transaction Reporting Analyst",
  company: `Employer ${id}`,
  coverage: { hit: 0, total: 0, mustMissing: 0 },
  inField: true,
  why: "unopened",
  opened: false,
  daysLeft: 20,
  foundDays: 9,
  archivedDays: null,
  foundAgain: false,
  searches: 1,
  stale: false,
  jobId: null,
  ...extra,
});
const rows = () => within(screen.getByRole("region", { name: "You may have missed" })).getAllByRole("listitem");

beforeEach(() => vi.clearAllMocks());

describe("You may have missed", () => {
  it("lists each posting with how it fits, why it is there, and what to act on first", () => {
    render(
      <MissedCard
        postings={[
          posting("a", { why: "soon", daysLeft: 2, coverage: { hit: 7, total: 9, mustMissing: 0 } }),
          posting("b", { searches: 3, stale: true }),
          posting("c", { why: "archived", daysLeft: null, archivedDays: 12, inField: false, coverage: { hit: 8, total: 10, mustMissing: 0 }, company: "" }),
        ]}
      />,
    );
    expect(screen.getByRole("heading", { level: 2, name: "You may have missed" })).toBeInTheDocument();
    expect(screen.getByText("3 good matches you haven't opened or acted on, best score first")).toBeInTheDocument();
    const [soon, unopened, archived] = rows();
    expect(soon).toHaveTextContent("Employer a · Transaction Reporting Analyst");
    // Its score, as Positions' ring shows it, and in words.
    expect(within(soon).getByRole("img", { name: "7 of 9 requirements covered" })).toHaveTextContent("7/9");
    expect(soon).toHaveTextContent("Strong fit · In your field · Not opened yet · found 9 days ago · Moves to the Archive in 2 days");
    expect(within(soon).getByText("Moves to the Archive in 2 days")).toHaveClass("text-warning");
    expect(within(unopened).getByRole("img", { name: "No requirements to cover yet" })).toBeInTheDocument();
    expect(unopened).toHaveTextContent("Not scored yet · In your field (word match) · Not opened yet · found 9 days ago by 3 searches · Check it is still open");
    // Without an employer, the title stands alone.
    expect(archived).toHaveTextContent(/Transaction Reporting AnalystStrong fit · In the Archive for 12 days/);
  });

  it("opens the posting itself in Positions, in the list it is in", () => {
    render(<MissedCard postings={[posting("a"), posting("b", { why: "soon", opened: true, daysLeft: 1 }), posting("c", { why: "archived", daysLeft: null, archivedDays: 3 })]} />);
    const links = screen.getAllByRole("link", { name: /^Read posting/ });
    expect(links.map((link) => link.getAttribute("href"))).toEqual(["/jobs?show=new&focus=JSEARCH%3Aa", "/jobs?focus=JSEARCH%3Ab", "/jobs?tab=archive&focus=JSEARCH%3Ac"]);
    expect(links[0]).toHaveAccessibleName("Read posting for Employer a, Transaction Reporting Analyst");
    // The ad's own link isn't offered twice: Read posting is the row's.
    expect(screen.queryByRole("link", { name: "Posting" })).not.toBeInTheDocument();
  });

  it("shows five, and the rest on request", async () => {
    const user = userEvent.setup();
    render(<MissedCard postings={Array.from({ length: 7 }, (_, index) => posting(`p${index}`))} />);
    expect(rows()).toHaveLength(5);
    await user.click(screen.getByRole("button", { name: "Show all 7" }));
    expect(rows()).toHaveLength(7);
    await user.click(screen.getByRole("button", { name: "Show fewer" }));
    expect(rows()).toHaveLength(5);
  });

  it("has the application written, and follows it", async () => {
    const user = userEvent.setup();
    render(<MissedCard postings={[posting("a")]} />);
    await user.click(screen.getByRole("button", { name: "Prepare" }));
    expect(prepareFieldPosting).toHaveBeenCalledWith({ postingId: "a" });
    expect(await screen.findByRole("button", { name: "Writing…" })).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Reading the posting");
  });

  it("follows an application already being written", () => {
    render(<MissedCard postings={[posting("a", { jobId: "job-9" })]} />);
    expect(screen.getByRole("button", { name: "Writing…" })).toBeInTheDocument();
  });

  it("dismisses a posting at once, and Undo puts it back as it was", async () => {
    const user = userEvent.setup();
    render(<MissedCard postings={[posting("a"), posting("b")]} />);
    await user.click(screen.getByRole("button", { name: "Dismiss Employer a, Transaction Reporting Analyst" }));
    expect(dismissMissedPosting).toHaveBeenCalledWith({ postingId: "a" });
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(screen.getByText("1 good match you haven't opened or acted on")).toBeInTheDocument();
    expect(router.refresh).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledWith("Dismissed. It won't come back, from any search.", { action: { label: "Undo", onClick: expect.any(Function) } });

    vi.mocked(toast).mock.calls[0][1]!.action!.onClick();
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(restoreMissedPosting).toHaveBeenCalledWith({ postingId: "a", ...before });
    expect(router.refresh).toHaveBeenCalledTimes(2);
  });

  it("keeps a posting that couldn't be dismissed", async () => {
    const user = userEvent.setup();
    vi.mocked(dismissMissedPosting).mockResolvedValueOnce({ ok: false, error: "That posting is no longer kept." });
    render(<MissedCard postings={[posting("a")]} />);
    await user.click(screen.getByRole("button", { name: /^Dismiss/ }));
    await waitFor(() => expect(dismissMissedPosting).toHaveBeenCalled());
    expect(rows()).toHaveLength(1);
    expect(toast).not.toHaveBeenCalled();
  });

  it("goes when the last one is dismissed", async () => {
    const user = userEvent.setup();
    render(<MissedCard postings={[posting("a")]} />);
    await user.click(screen.getByRole("button", { name: /^Dismiss/ }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "You may have missed" })).not.toBeInTheDocument());
  });
});
