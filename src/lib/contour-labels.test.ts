import { describe, expect, it } from "vitest";

import { byEmployer, employerDates, longDate } from "./contour-labels";

describe("career contour (jobauto fork)", () => {
  it("gives an employer's whole time whatever order its roles are in", () => {
    const older = { dates: "2015 – 2018", from: 2015 * 12, until: 2018 * 12 };
    const newer = { dates: "2019 – 2022", from: 2019 * 12, until: 2022 * 12 };
    expect(employerDates([newer, older])).toBe("2015 – 2022");
    expect(employerDates([older, newer])).toBe("2015 – 2022");
    expect(employerDates([older, { dates: "2019 – Present", from: 2019 * 12, until: Infinity }])).toBe("2015 – Present");
    expect(employerDates([{ dates: "", from: 0, until: 0 }])).toBe("");
  });

  it("puts roles next to each other at one employer together", () => {
    expect(byEmployer([{ company: "Beispiel GmbH" }, { company: "beispiel gmbh " }, { company: "Muster AG" }, { company: "" }, { company: "" }]).map((employer) => employer.roles.length)).toEqual([2, 1, 1, 1]);
  });

  it("writes a date of birth out, or nothing when it isn't a real date", () => {
    expect(longDate("1990-03-12", "en-GB")).toBe("12 March 1990");
    expect(longDate("1990-02-30", "en-GB")).toBe("");
  });
});
