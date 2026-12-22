"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";

import { PageHeader } from "@/components/page-header";
import { toast, toastResult } from "@/components/toast";
import { Button, buttonClassName } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import type { AiProvider } from "@/generated/prisma/enums";
import { useJob } from "@/hooks/use-job";
import { providerOption } from "@/lib/ai/provider-options";
import { retry } from "@/lib/jobs/actions";
import type { ImportProfileResult } from "@/lib/jobs/import-profile";
import { messages } from "@/lib/messages";
import { citationText } from "@/lib/citation";
import { BASICS_FIELDS, formatDateRange, formatMonthYear, languageLevelLabel, type BasicsField } from "@/lib/profile";
import { headingText, isHeadingLine } from "@/lib/point-groups";
import { BASICS_LABELS, fixKey, IMPORT_PROFILE_STEPS, importCounts, importedProfileSchema, type ImportedProfile, type ImportMode, type ImportWording } from "@/lib/profile-import";

import { JobProgress, jobStep } from "../../new/job-progress";
import { applyProfileImport, discardProfileImport } from "../actions";
import { levelRange } from "@/lib/profile-levels";
import { LevelsPicker, type LevelChoice } from "../levels-field";


/**
 * Import a profile from a resume file (E4-10): choose a PDF, Word or Markdown file, wait
 * while the AI sorts its text, then look at everything it found and merge it
 * into the profile or replace the profile with it. Nothing goes into the
 * profile before; the reading is deleted once it's used or set aside.
 */
export function ProfileImport({
  profileId,
  profileName,
  needsLevels = false,
  aiReady,
  provider,
  initialJobId,
  keptFor,
  inGuide = false,
}: {
  /** The profile it goes into (E24-1), and its name when there's more than one to choose from (E24-2). */
  profileId: string;
  profileName?: string;
  /** Whether it has no levels yet (E24-3): the reading's guess is shown to confirm, and taken. */
  needsLevels?: boolean;
  aiReady: boolean;
  provider: AiProvider;
  initialJobId: string | null;
  /** How long an unused reading is kept (Settings → Data and backups), e.g. "24 hours". */
  keptFor: string;
  /** Inside the setup guide (E21-6): no page header, and on to the guide's last step once it's in. */
  inGuide?: boolean;
}) {
  const router = useRouter();
  const [jobId, setJobId] = useState(initialJobId);
  const [revision, setRevision] = useState(0);
  const [file, setFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [confirmReplace, setConfirmReplace] = useState(false);
  const [chosenLevels, setLevels] = useState<LevelChoice | null>(null);
  // Asked before the reading (jobauto fork): may the AI change anything, or is the resume taken as it is?
  const [wording, setWording] = useState<ImportWording>("as-is");
  // The review's choices: the spelling fixes to leave out, and the roles whose suggested sub-headings to take.
  const [keepOriginal, setKeepOriginal] = useState<ReadonlySet<string>>(new Set());
  const [acceptGroups, setAcceptGroups] = useState<ReadonlySet<number>>(new Set());
  const toggled = <T,>(set: ReadonlySet<T>, value: T) => {
    const next = new Set(set);
    if (!next.delete(value)) next.add(value);
    return next;
  };
  const job = useJob<ImportProfileResult>(jobId, revision);
  // The reading's guess fills the picker (E24-3) until the user changes it.
  const guessed = job?.status === "DONE" ? job.result?.profile.levels : null;
  const levels: LevelChoice = chosenLevels ?? guessed ?? { from: "", to: "" };
  const fileId = useId();

  const phase = !jobId ? "choose" : job?.status === "DONE" && job.result ? "preview" : "reading";

  // E11-3: each phase replaces the last one's controls, so focus goes to its heading.
  const area = useRef<HTMLDivElement>(null);
  const shownPhase = useRef(phase);
  useEffect(() => {
    if (shownPhase.current === phase) return;
    shownPhase.current = phase;
    area.current?.querySelector<HTMLElement>("h2[tabindex], input[type=file]")?.focus();
  }, [phase]);

  const follow = (id: string | null) => {
    setJobId(id);
    // Another reading starts with no choices made.
    setKeepOriginal(new Set());
    setAcceptGroups(new Set());
    const here = inGuide ? "/welcome?step=profile" : `/profile/import?profile=${profileId}`;
    router.replace(id ? `${here}&job=${id}` : here);
  };

  // "Choose another file": the reading goes, with the resume's text.
  const startOver = () => {
    if (jobId) void discardProfileImport({ jobId });
    follow(null);
  };

  async function read() {
    if (!file) return toast("Choose your resume file first.");
    setUploading(true);
    try {
      const response = await fetch(`/api/profile/import?wording=${wording}`, {
        method: "POST",
        body: file,
        headers: { "content-type": file.type || "application/octet-stream" },
      });
      const body = (await response.json().catch(() => null)) as { jobId?: string; error?: string } | null;
      if (!response.ok || !body?.jobId) return toast(body?.error ?? messages.unexpected);
      follow(body.jobId);
    } catch {
      toast(messages.offline);
    } finally {
      setUploading(false);
    }
  }

  async function apply(mode: ImportMode) {
    if (!jobId) return;
    const range = levelRange(levels.from, levels.to);
    if (needsLevels && !range) return void toast("Choose the levels this profile is for.");
    setApplying(true);
    const result = toastResult(
      await applyProfileImport({ profileId, jobId, mode, keepOriginal: [...keepOriginal], acceptGroups: [...acceptGroups], ...(needsLevels && range ? { levels: range } : {}) }),
    );
    setApplying(false);
    if (result.ok) router.push(inGuide ? "/welcome?step=done" : `/profile?profile=${profileId}`);
  }

  return (
    <>
      {!inGuide && (
        <PageHeader
          breadcrumb={[{ label: "Profile", href: `/profile?profile=${profileId}` }, { label: "Import from a resume" }]}
          title="Import from a resume"
          description={`${profileName ? `Fill “${profileName}” from a resume you already have.` : "Start your profile from a resume you already have."} Nothing goes into your profile until you've seen what was found. The file's text is deleted once you've chosen, or after ${keptFor} if you don't.`}
          actions={
            <Link href={`/profile?profile=${profileId}`} className={buttonClassName("secondary")}>
              Back to your profile
            </Link>
          }
        />
      )}
      <div ref={area} className={inGuide ? "flex flex-col gap-6" : "flex max-w-[816px] flex-col gap-6 px-10 pb-20"}>
        {phase === "choose" && (
          <Card className="flex flex-col items-start gap-5">
            {!aiReady && (
              <p role="note" className="rounded-card bg-warning-surface px-4 py-3 text-meta text-warning">
                No AI provider is set up yet, so nothing can read the resume.{" "}
                <Link href={inGuide ? "/welcome?step=ai" : "/settings?section=ai"} className="font-medium text-warning underline underline-offset-2">
                  {inGuide ? "Choose one in the AI step" : "Choose one in Settings → AI provider"}
                </Link>
              </p>
            )}
            {aiReady && !providerOption(provider).local && (
              <p role="note" className="rounded-card bg-warning-surface px-4 py-3 text-meta text-warning">
                The resume&apos;s text, contact details included, is sent to {providerOption(provider).vendor ?? "your AI server"} to sort
                it into your profile.
              </p>
            )}
            <div className="flex flex-col gap-2">
              <label htmlFor={fileId} className="text-label text-muted">
                Your resume, as PDF, Word (.docx) or Markdown (.md)
              </label>
              <input
                id={fileId}
                type="file"
                accept=".pdf,.docx,.md,.markdown,.txt,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/markdown,text/plain"
                onChange={(event) => setFile(event.target.files?.[0] ?? null)}
                className="text-sm file:mr-3 file:rounded-control file:border file:border-line-control file:bg-input file:px-3 file:py-2 file:text-sm file:text-ink hover:file:border-line-strong"
              />
            </div>
            <fieldset className="flex flex-col gap-2">
              <legend className="mb-2 text-label text-muted">May the AI change anything in it?</legend>
              {(
                [
                  ["as-is", "Import as it is", "Every heading and point exactly as in your file, spelling included."],
                  ["fix-spelling", "Let AI fix spelling and grammar", "Same sentences, headings and facts. You'll see every change next to your original and can keep either."],
                ] as const
              ).map(([value, label, hint]) => (
                <label key={value} className="flex cursor-pointer items-start gap-3 rounded-card border border-line-field bg-input px-4 py-3 text-sm has-checked:border-line-strong">
                  <input type="radio" name="wording" value={value} checked={wording === value} onChange={() => setWording(value)} className="mt-1" />
                  <span className="flex flex-col gap-0.5">
                    <span className="font-medium text-ink">{label}</span>
                    <span className="text-meta text-muted">{hint}</span>
                  </span>
                </label>
              ))}
            </fieldset>
            <Button aria-disabled={!aiReady || !file || uploading || undefined} onClick={() => void (aiReady && !uploading ? read() : undefined)}>
              {uploading ? "Sending…" : "Read my resume →"}
            </Button>
          </Card>
        )}

        {phase === "reading" && (
          <JobProgress
            title="Reading your resume…"
            steps={IMPORT_PROFILE_STEPS}
            current={jobStep(IMPORT_PROFILE_STEPS, job)}
            error={job?.status === "FAILED" ? job.error : null}
            onRetry={() => void retry({ id: jobId! }).then((result) => toastResult(result).ok && setRevision((count) => count + 1))}
            onBack={startOver}
            backLabel="← Choose another file"
          />
        )}

        {phase === "preview" && job?.result && (
          <>
            <Preview
              profile={readProfile(job.result.profile)}
              keepOriginal={keepOriginal}
              onKeepOriginal={(key) => setKeepOriginal((set) => toggled(set, key))}
              acceptGroups={acceptGroups}
              onAcceptGroups={(entry) => setAcceptGroups((set) => toggled(set, entry))}
            />
            {needsLevels && (
              <Card className="flex flex-col gap-3">
                <h3 className="text-[15px] font-medium">The levels this profile is for</h3>
                <p className="text-meta text-pretty text-muted">
                  {job.result.profile.levels ? "Guessed from the roles in the resume. Change them if they're off." : "The resume has no roles to guess them from: choose them."}
                </p>
                <LevelsPicker value={levels} onChange={setLevels} />
              </Card>
            )}
            <Card className="flex flex-col gap-4">
              <p className="text-sm text-muted">
                <strong className="font-medium text-ink">Merge</strong> adds all this to your profile; where your profile already has the same
                detail, role, degree or reference, what the resume says wins. <strong className="font-medium text-ink">Replace</strong> clears your
                profile first.
              </p>
              <div className="flex flex-wrap items-center gap-3">
                <Button aria-disabled={applying || undefined} onClick={() => void (applying ? undefined : apply("merge"))}>
                  Merge into my profile
                </Button>
                <Button variant="secondary" aria-disabled={applying || undefined} onClick={() => setConfirmReplace(true)}>
                  Replace my profile…
                </Button>
                <Button variant="text" onClick={startOver}>
                  Choose another file
                </Button>
              </div>
            </Card>
            <ConfirmDialog
              open={confirmReplace}
              onOpenChange={setConfirmReplace}
              title="Replace your profile?"
              description="This profile's headline, summary, skills, roles, projects, education, certifications, publications and references are removed first; then it holds what was read from the resume. The basics and languages your profiles share take what the resume says and keep the rest. Sections you made and your facts stay. Your applications and their documents stay as they are."
              confirmLabel="Replace my profile"
              onConfirm={() => void apply("replace")}
            />
          </>
        )}
      </div>
    </>
  );
}

/** A reading as this version shows it: one made before points had fixes, sub-headings and sections gets them empty. */
const readProfile = (profile: ImportedProfile): ImportedProfile => {
  const parsed = importedProfileSchema.safeParse(profile);
  return parsed.success ? parsed.data : profile;
};

/** Everything read from the resume, with what couldn't be found in it marked. */
function Preview({
  profile,
  keepOriginal,
  onKeepOriginal,
  acceptGroups,
  onAcceptGroups,
}: {
  profile: ImportedProfile;
  /** The spelling fixes the user doesn't want, by key. */
  keepOriginal: ReadonlySet<string>;
  onKeepOriginal: (key: string) => void;
  /** The roles, by number, whose suggested sub-headings the user takes. */
  acceptGroups: ReadonlySet<number>;
  onAcceptGroups: (entry: number) => void;
}) {
  // In the order of the Basics form, whatever order the model answered in.
  const basics = BASICS_FIELDS.flatMap((field): [BasicsField, string][] => (profile.basics[field] ? [[field, profile.basics[field]]] : []));
  const fixes = (profile.summaryFix ? 1 : 0) + [...profile.experience, ...profile.projects].reduce((count, entry) => count + entry.fixes.length, 0);
  const changed = [...profile.experience, ...profile.projects].reduce((count, entry) => count + entry.changedLines.length, 0);
  const suggestions = profile.experience.filter((entry) => entry.groups.length > 0).length;
  return (
    <Card className="flex flex-col gap-7">
      <div className="flex flex-col gap-1">
        {/* Takes focus when the preview appears (E11-3). */}
        <h2 tabIndex={-1} className="font-serif text-section">
          Here&apos;s what your resume says
        </h2>
        <p className="text-meta text-muted">{importCounts(profile)}. Anything marked “check” isn&apos;t in the file word for word.</p>
        <p className="text-meta text-muted">
          {profile.wording === "fix-spelling"
            ? fixes > 0
              ? `${fixes} spelling ${fixes === 1 ? "fix" : "fixes"} to look at: each is shown under your original, and you can keep your original.`
              : profile.leftOut.some((note) => note.startsWith("Spelling wasn't checked"))
                ? "You asked for spelling fixes, but the AI model didn't answer: everything is as your file has it."
                : profile.leftOut.some((note) => note.startsWith("Kept as written"))
                  ? "You asked for spelling fixes: none is offered, since what the AI proposed changed more than spelling."
                  : "You asked for spelling fixes: nothing needed one."
            : "Imported as it is: every point is copied from your file, spelling included."}
          {changed > 0 && ` ${changed} ${changed === 1 ? "point isn't" : "points aren't"} in the file word for word: look for “check”.`}
          {suggestions > 0 && ` ${suggestions} ${suggestions === 1 ? "role has" : "roles have"} suggested sub-headings you can take.`}
        </p>
      </div>

      {profile.leftOut.length > 0 && (
        <Section title="Left out">
          <p className="text-meta text-muted">Worth a look before you go on: what the AI gave that the file doesn&apos;t say (not kept), and points of your file that weren&apos;t imported.</p>
          <ul className="flex list-disc flex-col gap-1 pl-5 text-sm">
            {profile.leftOut.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        </Section>
      )}

      {(basics.length > 0 || profile.links.length > 0) && (
        <Section title="Basics">
          <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-1.5 text-sm">
            {basics.map(([field, value]) => (
              <div key={field} className="contents">
                <dt className="text-muted">{BASICS_LABELS[field]}</dt>
                <dd className="whitespace-pre-line">
                  {field === "summary" && profile.summaryFix ? (
                    <Fix original={value} fixed={profile.summaryFix} kept={keepOriginal.has("summary")} onToggle={() => onKeepOriginal("summary")} />
                  ) : (
                    value
                  )}
                </dd>
              </div>
            ))}
            {/* Its links (E36-1), each under what it's called. */}
            {profile.links.map((link) => (
              <div key={link.url} className="contents">
                <dt className="text-muted">{link.label}</dt>
                <dd className="break-all">{link.url}</dd>
              </div>
            ))}
          </dl>
        </Section>
      )}

      {profile.skills.length > 0 && (
        <Section title="Skills">
          <ul className="flex flex-wrap gap-2 text-sm">
            {profile.skills.map((skill) => (
              <li key={skill.name} className="rounded-full border border-line-field bg-input px-3 py-1">
                {skill.name}
                {!skill.found && (
                  <>
                    {" "}
                    <Check>not in the file</Check>
                  </>
                )}
              </li>
            ))}
          </ul>
        </Section>
      )}

      {profile.languages.length > 0 && (
        <Section title="Languages">
          <ul className="flex flex-col gap-1 text-sm">
            {profile.languages.map((language) => (
              <li key={language.name}>
                {language.name}: {languageLevelLabel(language.level)}
                {!language.levelGiven && <span className="text-muted"> (no level given; change it any time)</span>}
              </li>
            ))}
          </ul>
        </Section>
      )}

      {profile.experience.length > 0 && (
        <Section title="Experience">
          {profile.experience.map((entry, index) => (
            <Entry
              key={index}
              title={[entry.role, entry.company].filter(Boolean).join(" · ")}
              meta={[entry.volunteering ? "Volunteering" : "", entry.location, formatDateRange(entry)].filter(Boolean).join(" · ")}
              unverified={entry.unverified}
            >
              {entry.descriptor && <p className="text-muted italic">{entry.descriptor}</p>}
              <Points
                entry={entry}
                keptFix={(line) => keepOriginal.has(fixKey("experience", index, line))}
                onKeepFix={(line) => onKeepOriginal(fixKey("experience", index, line))}
                grouped={acceptGroups.has(index)}
                onGrouped={() => onAcceptGroups(index)}
              />
              {entry.skills.length > 0 && <p className="text-muted">Skills: {entry.skills.join(" · ")}</p>}
            </Entry>
          ))}
        </Section>
      )}

      {profile.projects.length > 0 && (
        <Section title="Projects">
          {profile.projects.map((entry, index) => (
            <Entry
              key={index}
              title={entry.name}
              meta={[entry.link, formatDateRange(entry)].filter(Boolean).join(" · ")}
              unverified={entry.unverified}
            >
              <Points
                entry={entry}
                keptFix={(line) => keepOriginal.has(fixKey("project", index, line))}
                onKeepFix={(line) => onKeepOriginal(fixKey("project", index, line))}
              />
              {entry.skills.length > 0 && <p className="text-muted">Skills: {entry.skills.join(" · ")}</p>}
            </Entry>
          ))}
        </Section>
      )}

      {profile.education.length > 0 && (
        <Section title="Education">
          {profile.education.map((entry, index) => (
            <Entry
              key={index}
              title={[entry.degree, entry.school].filter(Boolean).join(" · ")}
              meta={formatDateRange(entry)}
              unverified={entry.unverified}
            >
              {entry.notes && <p>{entry.notes}</p>}
            </Entry>
          ))}
        </Section>
      )}

      {profile.certifications.length > 0 && (
        <Section title="Certifications">
          {profile.certifications.map((entry, index) => (
            <Entry
              key={index}
              title={[entry.name, entry.issuer].filter(Boolean).join(" · ")}
              meta={formatMonthYear(entry.year, entry.month)}
              unverified={entry.unverified}
            >
              {(entry.credentialId || entry.link) && <p>{[entry.credentialId, entry.link].filter(Boolean).join(" · ")}</p>}
            </Entry>
          ))}
        </Section>
      )}

      {profile.publications.length > 0 && (
        <Section title="Publications">
          {profile.publications.map((entry, index) => (
            <Entry key={index} title={citationText(entry.citation)} meta={entry.link} unverified={entry.unverified} />
          ))}
        </Section>
      )}

      {profile.sections.map((section, sectionIndex) => (
        <Section key={sectionIndex} title={section.title}>
          <p className="text-meta text-muted">A section of your own in the profile, a line per item.</p>
          <ul className="list-disc pl-5 text-sm">
            {section.items.map((item, index) => (
              <li key={index}>
                {item}
                {section.unverified.length > 0 && !section.unverified.every((words) => !item.startsWith(words.replace(/…$/, ""))) && (
                  <>
                    {" "}
                    <Check>not in the file word for word</Check>
                  </>
                )}
              </li>
            ))}
          </ul>
        </Section>
      ))}

      {profile.references.length > 0 && (
        <Section title="References">
          {profile.references.map((entry, index) => (
            <Entry
              key={index}
              title={entry.name}
              meta={[entry.relation, entry.company, entry.email, entry.phone].filter(Boolean).join(" · ")}
              unverified={entry.unverified}
            />
          ))}
        </Section>
      )}
    </Card>
  );
}

type ReadPoints = Pick<ImportedProfile["experience"][number], "bullets" | "changedLines" | "fixes" | "groups">;

/**
 * A role's or project's points as they were read (jobauto fork): sub-headings in bold, a point that isn't in the
 * file word for word marked “check”, each spelling fix under its original with a switch to keep the original, and,
 * for a role without sub-headings, the suggested ones to take or leave.
 */
function Points({
  entry,
  keptFix,
  onKeepFix,
  grouped = false,
  onGrouped,
}: {
  entry: ReadPoints;
  keptFix: (line: number) => boolean;
  onKeepFix: (line: number) => void;
  grouped?: boolean;
  onGrouped?: () => void;
}) {
  if (!entry.bullets) return null;
  const lines = entry.bullets.split("\n");
  const point = (line: number) => {
    const fix = entry.fixes.find((item) => item.line === line);
    return (
      <li key={line}>
        {fix ? <Fix original={lines[line]} fixed={fix.fixed} kept={keptFix(line)} onToggle={() => onKeepFix(line)} /> : lines[line]}
        {entry.changedLines.includes(line) && (
          <>
            {" "}
            <Check>not in the file word for word</Check>
          </>
        )}
      </li>
    );
  };
  // The points in runs, each under the sub-heading before it.
  const runs: { heading: string | null; lines: number[] }[] = [];
  lines.forEach((text, line) => {
    if (isHeadingLine(text)) runs.push({ heading: headingText(text), lines: [] });
    else if (text.trim()) (runs.at(-1) ?? runs[runs.push({ heading: null, lines: [] }) - 1]).lines.push(line);
  });
  const shown = grouped && entry.groups.length > 0 ? entry.groups.map((group) => ({ heading: group.heading, lines: group.lines })) : runs;
  return (
    <>
      {shown.map((run, index) => (
        <div key={index} className="flex flex-col gap-1">
          {run.heading && (
            <p className="font-medium">
              {run.heading}
              {grouped && <span className="ml-2 rounded-full bg-hover px-2 py-0.5 text-xs font-normal text-muted">suggested by AI</span>}
            </p>
          )}
          {run.lines.length > 0 && <ul className="list-disc pl-5">{run.lines.map(point)}</ul>}
        </div>
      ))}
      {entry.groups.length > 0 && onGrouped && (
        <label className="flex cursor-pointer items-start gap-2.5 rounded-card border border-line-field bg-input px-3 py-2.5">
          <input type="checkbox" checked={grouped} onChange={onGrouped} className="mt-0.5" />
          <span className="flex flex-col gap-0.5">
            <span className="font-medium text-ink">Use the suggested sub-headings</span>
            <span className="text-meta text-muted">
              Your file has none for this role. The AI suggests: {entry.groups.map((group) => group.heading).join(" · ")}. It only sorts your points under them; every point keeps
              its words.
            </span>
          </span>
        </label>
      )}
    </>
  );
}

/** A spelling fix under its original, and a switch to keep the original instead. */
function Fix({ original, fixed, kept, onToggle }: { original: string; fixed: string; kept: boolean; onToggle: () => void }) {
  return (
    <span className="flex flex-col gap-1">
      <span className={kept ? undefined : "text-muted line-through"}>
        <span className="sr-only">Your original: </span>
        {original}
      </span>
      <span className={kept ? "text-muted line-through" : undefined}>
        <span className="sr-only">With the spelling fixed: </span>
        {fixed}
      </span>
      <label className="flex w-fit cursor-pointer items-center gap-2 text-meta text-muted">
        <input type="checkbox" checked={kept} onChange={onToggle} />
        Keep my original
      </label>
    </span>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3 border-t border-line pt-5">
      <h3 className="text-[15px] font-medium">{title}</h3>
      {children}
    </section>
  );
}

function Entry({ title, meta, unverified, children }: { title: string; meta: string; unverified: string[]; children?: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5 text-sm">
      <p className="font-medium">
        {title}
        {unverified.length > 0 && (
          <>
            {" "}
            <Check>{unverified.map((word) => `“${word}”`).join(" and ")} not in the file</Check>
          </>
        )}
      </p>
      {meta && <p className="text-meta text-muted tabular-nums">{meta}</p>}
      {children}
    </div>
  );
}

/** "check": something the model returned that the file's text doesn't contain. */
function Check({ children }: { children: ReactNode }) {
  return (
    <span className="ml-2 rounded-full bg-warning-surface px-2 py-0.5 text-xs font-normal text-warning">
      check<span className="sr-only">: {children}</span>
    </span>
  );
}
