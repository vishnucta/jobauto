"use client";

import { X } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";

import { toast, toastResult } from "@/components/toast";
import { ScoreRing } from "@/components/score-ring";
import { buttonClassName } from "@/components/ui/button";
import { missedHref, missedLine, MISSED_SHOWN, missedSummary, type MissedPosting } from "@/lib/missed";

import { dismissMissedPosting, restoreMissedPosting } from "./actions";
import { PrepareButton } from "./do-today";

/**
 * You may have missed (jobauto fork, missed.ts): under Do today, the good
 * postings she never opened, or opened and left until the Archive, the best
 * score first, each with its score as Positions' ring shows it. Each row
 * opens the posting in Positions, has its application written, or dismisses
 * it for good. Shown only while there is something in it.
 */
export function MissedCard({ postings }: { postings: MissedPosting[] }) {
  const router = useRouter();
  const [all, setAll] = useState(false);
  // Dismissed here: gone at once, before the page reads the list again.
  const [gone, setGone] = useState<readonly string[]>([]);
  const left = postings.filter((posting) => !gone.includes(posting.postingId));
  if (left.length === 0) return null;
  const shown = all ? left : left.slice(0, MISSED_SHOWN);

  const dismiss = async (posting: MissedPosting) => {
    const result = toastResult(await dismissMissedPosting({ postingId: posting.postingId }));
    if (!result.ok) return;
    setGone((ids) => [...ids, posting.postingId]);
    router.refresh();
    toast("Dismissed. It won't come back, from any search.", {
      action: {
        label: "Undo",
        onClick: () =>
          void restoreMissedPosting({ postingId: posting.postingId, ...result.data }).then((undone) => {
            if (!toastResult(undone).ok) return;
            setGone((ids) => ids.filter((id) => id !== posting.postingId));
            router.refresh();
          }),
      },
    });
  };

  return (
    <section aria-labelledby="missed-heading" className="col-span-full flex flex-col rounded-panel border border-line-card bg-card px-6 pt-[22px] pb-3.5 max-sm:px-4">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 pb-3">
        <h2 id="missed-heading" className="font-serif text-section">
          You may have missed
        </h2>
        <p className="text-meta text-muted">{missedSummary(left.length)}</p>
      </div>
      <ul>
        {shown.map((posting) => (
          <MissedRow key={posting.postingId} posting={posting} onDismiss={() => void dismiss(posting)} />
        ))}
      </ul>
      {left.length > MISSED_SHOWN && (
        <button type="button" onClick={() => setAll(!all)} className="self-start py-2 text-meta text-muted underline underline-offset-3 hover:text-ink">
          {all ? "Show fewer" : `Show all ${left.length}`}
        </button>
      )}
    </section>
  );
}

/** One missed posting: its score, why it's here, then Read posting (in Positions), Prepare and Dismiss. */
function MissedRow({ posting, onDismiss }: { posting: MissedPosting; onDismiss: () => void }) {
  const { parts, warnings } = missedLine(posting);
  const name = [posting.company, posting.title].filter(Boolean).join(", ");
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-line py-[13px]">
      {/* How many of its requirements her profile covers; a dash until it's scored. */}
      <ScoreRing hit={posting.coverage.hit} total={posting.coverage.total} className="min-w-[58px] justify-center" />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5 max-sm:basis-[calc(100%-4.5rem)]">
        <p className="truncate text-field max-sm:whitespace-normal">
          <span className="font-medium">{posting.company || posting.title}</span>
          {posting.company && <span className="text-muted"> · {posting.title}</span>}
        </p>
        <p className="text-meta text-pretty text-muted">
          {parts.join(" · ")}
          {warnings.map((warning) => (
            <span key={warning}>
              {" · "}
              <span className="text-warning">{warning}</span>
            </span>
          ))}
        </p>
      </div>
      <div className="flex flex-none flex-wrap items-center gap-3 max-sm:pl-5">
        <Link href={missedHref(posting)} className={buttonClassName("secondary", "sm")}>
          Read posting <span className="sr-only">for {name}</span>
        </Link>
        {/* Without a link of its own: Read posting is this row's. */}
        <PrepareButton item={{ kind: "field", postingId: posting.postingId, title: posting.title, company: posting.company, coverage: posting.coverage, url: "", jobId: posting.jobId, stale: posting.stale }} />
        <button
          type="button"
          onClick={onDismiss}
          aria-label={`Dismiss ${name}`}
          title="Dismiss: not for me"
          className="grid size-[30px] place-items-center rounded-control text-muted hover:bg-hover hover:text-ink"
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>
    </li>
  );
}
