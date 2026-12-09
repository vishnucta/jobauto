import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { GapForm } from "./gap-form";

const roles = [
  { id: "e1", label: "Beispiel GmbH, 2022 – 2026" },
  { id: "e2", label: "Muster AG, 2019 – 2022" },
  { id: "e3", label: "Probe KG, 2015 – 2019" },
];

function form(onAdd = vi.fn(async () => {})) {
  render(<GapForm skill="Jira" roles={roles} onAdd={onAdd} onKnown={() => {}} onCancel={() => {}} />);
  return onAdd;
}

describe("GapForm: where you used it (jobauto fork)", () => {
  it("starts with the first role ticked, and sends it alone", async () => {
    const user = userEvent.setup();
    const onAdd = form();
    expect(screen.getByRole("checkbox", { name: roles[0].label })).toBeChecked();
    await user.click(screen.getByRole("button", { name: "Add to profile" }));
    expect(onAdd).toHaveBeenCalledWith({ experienceId: "e1", did: "" });
  });

  it("takes several roles: the first in the profile's order gets the line, the others are linked too", async () => {
    const user = userEvent.setup();
    const onAdd = form();
    await user.click(screen.getByRole("checkbox", { name: roles[2].label }));
    await user.click(screen.getByRole("checkbox", { name: roles[1].label }));
    await user.type(screen.getByLabelText(/What you did with it/), " Wrote the tickets ");
    expect(screen.getByText("Added as a point to Beispiel GmbH, 2022 – 2026 only.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Add to profile" }));
    expect(onAdd).toHaveBeenCalledWith({ experienceId: "e1", did: "Wrote the tickets", alsoIn: ["e2", "e3"] });
  });

  it("with no role ticked, adds it to the skills only", async () => {
    const user = userEvent.setup();
    const onAdd = form();
    await user.click(screen.getByRole("checkbox", { name: roles[0].label }));
    expect(screen.queryByLabelText(/What you did with it/)).toBeNull();
    await user.click(screen.getByRole("button", { name: "Add to profile" }));
    expect(onAdd).toHaveBeenCalledWith({ experienceId: null, did: "" });
  });
});
