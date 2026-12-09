"use client";

import { useEffect, useState } from "react";

import type { AiActivity } from "@/lib/ai/provider-options";

/**
 * The busy pill (jobauto fork): "Groq is thinking…" in the corner of every
 * page while an AI provider works on something, named after whichever one is
 * at work right now, so it turns into "Claude is thinking…" the moment the
 * backup takes over (ai/fallback.ts). It follows /api/ai/activity, and goes
 * away when nothing is thinking.
 */
export function AiThinking() {
  const [activity, setActivity] = useState<AiActivity | null>(null);

  useEffect(() => {
    // EventSource reconnects by itself after a dropped connection.
    const source = new EventSource("/api/ai/activity");
    source.onmessage = (event: MessageEvent<string>) => setActivity(JSON.parse(event.data) as AiActivity | null);
    return () => source.close();
  }, []);

  return (
    <div className="pointer-events-none fixed right-4 bottom-4 z-40 max-sm:bottom-20 sm:right-6 sm:bottom-6">
      <p role="status" aria-live="polite" className="sr-only">
        {activity ? `${activity.name} is thinking` : ""}
      </p>
      {activity && (
        // A new name slides in, so the switch to the backup is seen.
        <div
          key={activity.provider}
          aria-hidden="true"
          className="flex items-center gap-2.5 rounded-full bg-inverse py-2 pr-4 pl-2 text-sm text-on-inverse shadow-toast motion-safe:animate-toast-in"
        >
          <span className="grid size-6 place-items-center rounded-full bg-on-inverse/15 text-xs font-medium">{activity.name.charAt(0)}</span>
          <span>{activity.name} is thinking</span>
          <span className="flex items-center gap-[3px] text-on-inverse-muted">
            {[0, 150, 300].map((delay) => (
              <span key={delay} className="size-1.5 rounded-full bg-current motion-safe:animate-thinking-dot" style={{ animationDelay: `${delay}ms` }} />
            ))}
          </span>
        </div>
      )}
    </div>
  );
}
