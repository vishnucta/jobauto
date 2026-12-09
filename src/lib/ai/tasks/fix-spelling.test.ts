import { describe, expect, it } from "vitest";

import { MockProvider } from "../providers/mock";

import { fixSpelling, isSpellingFix } from "./fix-spelling";

const options = { creativity: "BALANCED" as const, strict: true, language: null };

describe("fixSpelling (jobauto fork)", () => {
  it("keeps a spelling fix and a doubled word taken out, by the line's own number", async () => {
    const lines = ["## Vendor accounts", "Answered vendor queires within 2 days", "Closed the month", "Approved by the by the finance lead"];
    const provider = new MockProvider({
      reply: () => ({
        lines: [
          { number: 1, text: "Answered vendor queries within 2 days" },
          { number: 3, text: "Approved by the finance lead" },
        ],
      }),
    });
    const { data } = await fixSpelling(provider, { lines }, options);
    expect(data).toEqual({ fixes: [{ line: 1, fixed: "Answered vendor queries within 2 days" }, { line: 3, fixed: "Approved by the finance lead" }], rejected: 0 });
    // The sub-heading is never sent.
    expect(provider.calls[0].messages[0].content).not.toContain("Vendor accounts");
    expect(provider.calls[0].messages[0].content).toContain("1. Answered vendor queires within 2 days");
  });

  it("drops a correction that rewords, changes a number or adds a name, and counts it", async () => {
    const lines = ["Answered vendor queires within 2 days", "Closed the month in 5 days", "Reconciled the accounts"];
    const provider = new MockProvider({
      reply: () => ({
        lines: [
          { number: 1, text: "Resolved all supplier questions quickly and well" },
          { number: 2, text: "Closed the month in 3 days" },
          { number: 3, text: "Reconciled the accounts at Deutsche Bank" },
          { number: 9, text: "A line nobody sent" },
        ],
      }),
    });
    expect((await fixSpelling(provider, { lines }, options)).data).toEqual({ fixes: [], rejected: 3 });
  });

  it("asks nothing when there are only sub-headings", async () => {
    const provider = new MockProvider({ reply: () => ({ lines: [] }) });
    expect((await fixSpelling(provider, { lines: ["## Only this"] }, options)).data).toEqual({ fixes: [], rejected: 0 });
    expect(provider.calls).toHaveLength(0);
  });

  it("judges a fix by how few words it touches", () => {
    expect(isSpellingFix("Handeled the KYC check for new clients", "Handled the KYC check for new clients")).toBe(true);
    expect(isSpellingFix("Handled the KYC check", "Managed every compliance review")).toBe(false);
  });
  it("never takes a change of meaning for a fix", () => {
    for (const [original, changed] of [
      ["Did not miss any month-end deadlines", "Did miss any month-end deadlines"],
      ["Was responsible for payments", "Was not responsible for payments"],
      ["Increased processing costs for the team", "Decreased processing costs for the team"],
      ["Ran the payment run every March", "Ran the payment run every May"],
      ["Prepared the weekly cash report", "Prepared the monthly cash report"],
      ["Managed a budget of €5m", "Managed a budget of $5m"],
      ["Changed the error rate by -5%", "Changed the error rate by 5%"],
      ["Processed 1,500 invoices a month", "Processed 1.500 invoices a month"],
      ["Managed acounts payable", "## Managed accounts payable"],
    ]) {
      expect([original, isSpellingFix(original, changed)]).toEqual([original, false]);
    }
  });

  it("takes ordinary fixes, in German too", () => {
    for (const [original, fixed] of [
      ["Bearbeitung von Rechnugen und Mahnungen", "Bearbeitung von Rechnungen und Mahnungen"],
      ["Built reports in Mircosoft Excel", "Built reports in Microsoft Excel"],
      ["Recieved and processsed supplier invoices", "Received and processed supplier invoices"],
      ["Saved alot of time at month end", "Saved a lot of time at month end"],
      ["Worked with auditors to ensure the books closed on time", "Worked with auditors ensuring the books closed on time"],
      ["Reported to finance lead every week", "Reported to the finance lead every week"],
    ]) {
      expect([original, isSpellingFix(original, fixed)]).toEqual([original, true]);
    }
  });
});
