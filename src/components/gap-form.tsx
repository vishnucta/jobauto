"use client";

import { useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/cn";

/**
 * What a gap's "Add to profile" sends (E30-5): the role it was used in, and what was done there. With several roles
 * ticked (jobauto fork), `experienceId` is the first of them, which gets the line, and `alsoIn` the others.
 */
export type GapAnswer = { experienceId: string | null; did: string; alsoIn?: string[] };

/**
 * Adding a gap's skill to the profile (E30-5, design 4g): where it was used
 * and, optionally, what was done there, which becomes a line in that role.
 * Or "I don't have this". Esc closes it.
 */
export function GapForm({
  skill,
  roles,
  onAdd,
  onKnown,
  onCancel,
  className,
}: {
  skill: string;
  roles: readonly { id: string; label: string }[];
  onAdd: (answer: GapAnswer) => Promise<void>;
  onKnown: () => void;
  onCancel: () => void;
  className?: string;
}) {
  // The roles ticked; the first is ticked to start with, as the likeliest. None ticked: only the skills.
  const [ticked, setTicked] = useState<readonly string[]>(roles[0] ? [roles[0].id] : []);
  const [did, setDid] = useState("");
  const [pending, startTransition] = useTransition();
  // In the roles' own order, whatever order they were ticked in.
  const chosen = roles.filter((entry) => ticked.includes(entry.id));
  const role = chosen[0]?.id ?? "";
  const add = () =>
    startTransition(() =>
      onAdd({ experienceId: role || null, did: role ? did.trim() : "", ...(chosen.length > 1 ? { alsoIn: chosen.slice(1).map((entry) => entry.id) } : {}) }),
    );
  return (
    <div
      role="group"
      aria-label={`Add ${skill} to your profile`}
      onKeyDown={(event) => {
        if (event.key === "Escape") onCancel();
      }}
      className={cn("flex flex-col gap-3 border-t border-line pt-3", className)}
    >
      <p className="text-meta text-muted">Only add it if it&apos;s true. Dossier will use it from here on.</p>
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-2 text-label font-medium">Where you used it</legend>
        {roles.map((entry, index) => (
          <Checkbox
            key={entry.id}
            label={entry.label}
            checked={ticked.includes(entry.id)}
            onChange={(event) => setTicked((current) => (event.target.checked ? [...current, entry.id] : current.filter((id) => id !== entry.id)))}
            autoFocus={index === 0}
          />
        ))}
        <p className="text-meta text-muted">{roles.length === 0 ? "Your profile has no roles yet: it goes to your skills." : "Tick every role you used it in. With none ticked it goes to your skills only."}</p>
      </fieldset>
      {role && (
        <Textarea
          label={
            <>
              What you did with it <span className="font-normal text-muted">· optional</span>
            </>
          }
          rows={3}
          maxLength={500}
          value={did}
          onChange={(event) => setDid(event.target.value)}
          placeholder={`e.g. Set up ${skill} for the team's deploys`}
          hint={chosen.length > 1 ? `Added as a point to ${chosen[0].label} only.` : undefined}
        />
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button size="sm" aria-disabled={pending || undefined} onClick={() => !pending && add()}>
          Add to profile
        </Button>
        <Button variant="text" size="sm" onClick={onKnown}>
          I don&apos;t have this
        </Button>
      </div>
    </div>
  );
}
