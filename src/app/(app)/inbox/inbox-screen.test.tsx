import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { checkInbox, dismissEmail, linkEmail } from "@/lib/google/actions";
import type { EmailView } from "@/lib/google/inbox-data";

import { InboxScreen } from "./inbox-screen";

vi.mock("@/lib/google/actions", () => ({
  checkInbox: vi.fn(async () => ({ ok: true, data: null })),
  dismissEmail: vi.fn(async () => ({ ok: true, data: null })),
  linkEmail: vi.fn(async () => ({ ok: true, data: null })),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }), usePathname: () => "/inbox" }));
vi.mock("@/components/toast", () => ({ toast: vi.fn(), toastResult: (result: unknown) => result }));

const email = (extra: Partial<EmailView>): EmailView => ({
  id: "e1",
  threadId: "t1",
  direction: "INCOMING",
  fromName: "Anna Keller",
  fromAddress: "anna@northwind.example",
  subject: "Re: Application",
  body: "Could we talk?",
  sentAt: new Date("2026-10-17T13:02:00Z"),
  kind: "INTERVIEW",
  summary: "Invites you to a call.",
  questions: [],
  suggestedStatus: null,
  confirmedAt: null,
  replyDraft: "",
  replyGaps: [],
  handled: false,
  read: true,
  application: { id: "nw", company: "Northwind", role: "Designer", status: "SENT" },
  ...extra,
});

const invite = email({});
const rejection = email({ id: "e3", kind: "REJECTION", handled: true, summary: "Won't go ahead." });
const notice = email({ id: "e4", kind: "OTHER", summary: "Says the saved job is still open." });
const thanks = email({ id: "e5", kind: "ACKNOWLEDGEMENT", handled: true, summary: "Confirms they got it." });
const inbox = {
  waiting: [notice, invite],
  unmatched: [email({ id: "e2", fromName: "Acme Talent", subject: "A role for you", application: null, kind: null })],
  updates: [thanks, rejection],
};
const outcomes = { positive: [invite], rejections: [rejection] };
const none = { positive: [], rejections: [] };

describe("InboxScreen (E15-3)", () => {
  it("lists positive responses and rejections first, then everything else and unmatched mail (jobauto fork)", async () => {
    const user = userEvent.setup();
    render(<InboxScreen inbox={inbox} outcomes={outcomes} connected configured lastSync={new Date("2026-10-18T10:00:00Z")} problem={null} aiReady timeZone="UTC" applications={[{ id: "nw", label: "Northwind, Designer" }]} />);
    expect(screen.getAllByRole("region").map((region) => region.getAttribute("aria-label"))).toEqual(["Positive responses", "Rejections", "Everything else", "Needs a look"]);
    const positive = screen.getByRole("region", { name: "Positive responses" });
    expect(within(positive).getByRole("link")).toHaveAttribute("href", "/applications/nw?tab=conversation");
    expect(within(positive).getByText("Invites you to a call.")).toBeInTheDocument();
    // Not answered yet: said on the row.
    expect(within(positive).getByText("Needs an answer")).toBeInTheDocument();
    const rejections = screen.getByRole("region", { name: "Rejections" });
    expect(within(rejections).getAllByRole("link")).toHaveLength(1);
    expect(rejections).toHaveTextContent("Won't go ahead.");
    // "Rejection" in red; other kinds keep their usual colour.
    expect(within(rejections).getByText("Rejection")).toHaveClass("text-danger");
    expect(within(positive).getByText("Interview invite")).not.toHaveClass("text-danger");
    // The rest once each, without what's shown above; the ones still waiting first.
    const rest = screen.getByRole("region", { name: "Everything else" });
    expect(within(rest).getAllByRole("link").map((link) => link.textContent)).toEqual([expect.stringContaining("Says the saved job is still open."), expect.stringContaining("Confirms they got it.")]);
    expect(screen.getByText("Checked 18 Oct, 10:00")).toBeInTheDocument();

    const unmatched = screen.getByRole("region", { name: "Needs a look" });
    await user.selectOptions(within(unmatched).getByRole("combobox", { name: "Link to application" }), "nw");
    await user.click(within(unmatched).getByRole("button", { name: "Link" }));
    expect(linkEmail).toHaveBeenCalledWith({ emailId: "e2", applicationId: "nw" });
    await user.click(within(unmatched).getByRole("button", { name: "Not job-related" }));
    expect(dismissEmail).toHaveBeenCalledWith({ emailId: "e2" });
    await user.click(screen.getByRole("button", { name: "Check now" }));
    expect(checkInbox).toHaveBeenCalled();
  });

  it("says once that mail isn't read without an AI provider (#358)", () => {
    const { rerender } = render(<InboxScreen inbox={inbox} outcomes={outcomes} connected configured lastSync={null} problem={null} aiReady={false} applications={[]} />);
    const note = screen.getByRole("note");
    expect(note).toHaveTextContent(/^Mail isn't read yet: without an AI provider/);
    expect(within(note).getByRole("link", { name: "Choose one in Settings → AI provider" })).toHaveAttribute("href", "/settings?section=ai");
    rerender(<InboxScreen inbox={inbox} outcomes={outcomes} connected configured lastSync={null} problem={null} aiReady applications={[]} />);
    expect(screen.queryByRole("note")).not.toBeInTheDocument();
  });

  it("says so when there are no positive responses or rejections yet", () => {
    render(<InboxScreen inbox={{ waiting: [notice], unmatched: [], updates: [] }} outcomes={none} connected configured lastSync={null} problem={null} aiReady applications={[]} />);
    expect(screen.getByRole("region", { name: "Positive responses" })).toHaveTextContent("None yet.");
    expect(screen.getByRole("region", { name: "Rejections" })).toHaveTextContent("None.");
    expect(screen.getByRole("region", { name: "Everything else" })).toHaveTextContent("Says the saved job is still open.");
  });

  it("points to Settings until Gmail is connected", () => {
    render(<InboxScreen inbox={{ waiting: [], unmatched: [], updates: [] }} outcomes={none} connected={false} configured={false} lastSync={null} problem={null} aiReady applications={[]} />);
    expect(screen.getByRole("link", { name: "Set up Google" })).toHaveAttribute("href", "/settings?section=google");
    expect(screen.getByText("Nothing here yet.")).toBeInTheDocument();
  });
});
