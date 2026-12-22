import { describe, expect, it } from "vitest";

import { applyAnswersSchema, buildAnswerSet, DEFAULT_APPLY_ANSWERS, linkAnswers, splitName } from "./answers";

const basics = {
  name: "Erika Mustermann",
  email: "p@example.com",
  phone: "+49 170 1234567",
  street: "Musterstraße",
  houseNumber: "12",
  postalCode: "20095",
  city: "Hamburg",
  country: "Germany",
  links: [{ label: "LinkedIn", url: "https://www.linkedin.com/in/p" }],
  dob: "1985-01-15",
};

describe("the standard answers (Phase A)", () => {
  it("read as their defaults when missing or broken", () => {
    expect(DEFAULT_APPLY_ANSWERS).toEqual({
      salary: "",
      startDate: "",
      noticePeriod: "",
      street: "",
      postalCode: "",
      workPermit: true,
      germanCourse: "",
      degreeRecognition: "",
      mobility: "",
      germanLevel: "A2",
      englishLevel: "C1",
      autoSubmit: false,
    });
    expect(applyAnswersSchema.parse({ germanLevel: "Z9", workPermit: "maybe", salary: 42 })).toMatchObject({ germanLevel: "A2", workPermit: true, salary: "" });
  });

  it("split a name into first and last", () => {
    expect(splitName("Erika Mustermann")).toEqual({ first: "Erika", last: "Mustermann" });
    expect(splitName("Anna Maria Schmidt")).toEqual({ first: "Anna Maria", last: "Schmidt" });
    expect(splitName("Cher")).toEqual({ first: "Cher", last: "Cher" });
    expect(splitName("  ")).toEqual({ first: "", last: "" });
  });

  it("build the set from the profile, the saved answers and the letter", () => {
    const set = buildAnswerSet({
      basics,
      answers: { ...DEFAULT_APPLY_ANSWERS, salary: "55.000 €", startDate: "sofort", workPermit: true },
      letterParagraphs: [" Sehr geehrte Damen und Herren, ", "", "ich bewerbe mich."],
    });
    expect(set).toMatchObject({
      firstName: "Erika",
      lastName: "Mustermann",
      fullName: "Erika Mustermann",
      street: "Musterstraße 12",
      houseNumber: "12",
      postalCode: "20095",
      city: "Hamburg",
      country: "Germany",
      salary: "55.000 €",
      startDate: "sofort",
      workPermit: "yes",
      sponsorship: "no",
      germanLevel: "A2",
      englishLevel: "C1",
      message: "Sehr geehrte Damen und Herren,\n\nich bewerbe mich.",
    });
  });

  it("take the LinkedIn page and the website from the profile's links", () => {
    expect(buildAnswerSet({ basics, answers: DEFAULT_APPLY_ANSWERS, letterParagraphs: [] })).toMatchObject({ linkedin: "https://www.linkedin.com/in/p", website: "" });
    const links = [
      { label: "Code", url: "github.com/erika-mustermann" },
      { label: "Profil", url: " de.linkedin.com/in/erika-mustermann " },
      { label: "Portfolio", url: "erika-mustermann.example.com" },
    ];
    // LinkedIn by its address, whatever it's called; a website or portfolio before any other link.
    expect(linkAnswers(links)).toEqual({ linkedin: "de.linkedin.com/in/erika-mustermann", website: "erika-mustermann.example.com" });
    expect(linkAnswers(links.slice(0, 2))).toEqual({ linkedin: "de.linkedin.com/in/erika-mustermann", website: "github.com/erika-mustermann" });
    // As a profile from before 1.16 reads: Website and LinkedIn, as its first two links.
    expect(linkAnswers([{ label: "Website", url: "example.com" }, { label: "LinkedIn", url: "linkedin.com/in/p" }])).toEqual({ linkedin: "linkedin.com/in/p", website: "example.com" });
    expect(linkAnswers([])).toEqual({ linkedin: "", website: "" });
  });

  it("take the address from the profile, over street and postal code saved before the profile held them", () => {
    const set = buildAnswerSet({ basics, answers: { ...DEFAULT_APPLY_ANSWERS, street: "Neue Str. 1", postalCode: "22222", workPermit: false }, letterParagraphs: [] });
    expect(set).toMatchObject({ street: "Musterstraße 12", postalCode: "20095", workPermit: "no", sponsorship: "yes", message: "" });
  });

  it("fall back on street and postal code saved before, while the profile has neither", () => {
    const empty = { ...basics, street: "", houseNumber: "", postalCode: "" };
    const set = buildAnswerSet({ basics: empty, answers: { ...DEFAULT_APPLY_ANSWERS, street: "Neue Str. 1", postalCode: "22222" }, letterParagraphs: [] });
    expect(set).toMatchObject({ street: "Neue Str. 1", houseNumber: "", postalCode: "22222" });
  });
});
