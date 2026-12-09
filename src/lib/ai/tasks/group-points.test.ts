import { describe, expect, it } from "vitest";

import { MockProvider } from "../providers/mock";

import { groupPoints } from "./group-points";

const options = { creativity: "BALANCED" as const, strict: true, language: null };
const lines = ["Reconciled 12 bank accounts", "Processed supplier invoices", "Cleared open bank items", "Ran the weekly payment run", "Prepared the audit file"];

describe("groupPoints (jobauto fork)", () => {
  it("returns headings with the lines they take, by number only, groups by their first line", async () => {
    const provider = new MockProvider({
      reply: () => ({
        groups: [
          { heading: "## Accounts payable:", points: [4, 2] },
          { heading: "Bank accounting", points: [1, 3] },
          { heading: "Audit", points: [5] },
        ],
      }),
    });
    const { data } = await groupPoints(provider, { role: "Accountant, Beispiel GmbH", lines }, options);
    expect(data).toEqual([
      { heading: "Bank accounting", lines: [0, 2] },
      { heading: "Accounts payable", lines: [1, 3] },
      { heading: "Audit", lines: [4] },
    ]);
    expect(provider.calls[0].messages[0].content).toContain("1. Reconciled 12 bank accounts");
  });

  it("gives nothing when a point is left out or used twice, or the role has few points", async () => {
    const missing = new MockProvider({ reply: () => ({ groups: [{ heading: "Bank", points: [1, 3] }, { heading: "Payable", points: [2, 4] }] }) });
    expect((await groupPoints(missing, { role: "", lines }, options)).data).toBeNull();
    const twice = new MockProvider({ reply: () => ({ groups: [{ heading: "Bank", points: [1, 3, 5] }, { heading: "Payable", points: [2, 4, 5] }] }) });
    expect((await groupPoints(twice, { role: "", lines }, options)).data).toBeNull();
    const few = new MockProvider({ reply: () => ({ groups: [] }) });
    expect((await groupPoints(few, { role: "", lines: lines.slice(0, 3) }, options)).data).toBeNull();
    expect(few.calls).toHaveLength(0);
  });
});
