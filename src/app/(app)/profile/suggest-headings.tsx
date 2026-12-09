"use client";

import { useState } from "react";

import { toastResult } from "@/components/toast";
import { Button } from "@/components/ui/button";
import { hasHeadings, pointGroups } from "@/lib/point-groups";

import { suggestSubHeadings } from "./profiles-actions";

/**
 * "Suggest sub-headings" under a role's points (jobauto fork): the AI sorts
 * the points the role has under two to five sub-headings, without changing a
 * word of them, and nothing is taken until the user says so. Only offered
 * for a role with four points or more and no sub-headings yet.
 */
export function SuggestHeadings({ role, bullets, onAccept }: { role: string; bullets: string; onAccept: (bullets: string) => void }) {
  const [working, setWorking] = useState(false);
  // The suggestion, and the points it was made for: it goes once they're edited.
  const [suggestion, setSuggestion] = useState<{ bullets: string; madeFor: string } | null>(null);
  const lines = bullets.split("\n").filter((line) => line.trim());
  const proposed = suggestion?.madeFor === bullets ? suggestion.bullets : null;
  if (!proposed && (lines.length < 4 || hasHeadings(lines))) return null;

  const suggest = async () => {
    setWorking(true);
    const result = toastResult(await suggestSubHeadings({ role, bullets }));
    setWorking(false);
    if (result.ok && result.data) setSuggestion({ bullets: result.data.bullets, madeFor: bullets });
  };

  return (
    <div className="col-span-2 flex flex-col gap-3">
      {!proposed && (
        <div className="flex flex-wrap items-center gap-3">
          <Button type="button" variant="secondary" size="sm" aria-disabled={working || undefined} onClick={() => void (working ? undefined : suggest())}>
            {working ? "Thinking…" : "Suggest sub-headings"}
          </Button>
          <p className="text-label text-muted">The AI sorts these points under sub-headings. It never changes their words, and you choose whether to take it.</p>
        </div>
      )}
      {proposed && (
        <div className="flex flex-col gap-3 rounded-card border border-line-field bg-input px-4 py-3 text-sm">
          <p className="font-medium text-ink">Suggested sub-headings</p>
          {pointGroups(proposed.split("\n")).map((group, index) => (
            <div key={index} className="flex flex-col gap-1">
              {group.heading && <p className="font-medium">{group.heading}</p>}
              <ul className="list-disc pl-5">
                {group.points.map((point) => (
                  <li key={point.index}>{point.text}</li>
                ))}
              </ul>
            </div>
          ))}
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              onClick={() => {
                onAccept(proposed);
                setSuggestion(null);
              }}
            >
              Use these sub-headings
            </Button>
            <Button type="button" variant="secondary" size="sm" onClick={() => setSuggestion(null)}>
              No thanks
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
