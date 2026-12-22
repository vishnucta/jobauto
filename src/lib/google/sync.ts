import "server-only";

import { z } from "zod";

import { ApplicationStatus, DocumentKind, EmailDirection } from "@/generated/prisma/enums";
import { getAiProvider } from "@/lib/ai";
import { isAiConfigured } from "@/lib/ai/config";
import { loadTaskOptions } from "@/lib/ai/task-options";
import { classifyReply } from "@/lib/ai/tasks";
import { emit } from "@/lib/notifications/notify";
import { unitsSchema } from "@/lib/application-data";
import { emailParts } from "@/lib/application-email";
import { logServerError, logServerWarning } from "@/lib/log";
import { prisma } from "@/lib/prisma";
import type { SettingsData } from "@/lib/settings";
import { loadSettings, saveSettings } from "@/lib/settings-data";
import { lastKnownTimeZone } from "@/lib/time-zone";

import { googleConnection, loadGoogleAccount } from "./account";
import { pullInterviewEvents } from "./availability";
import { GoogleError, isGoogleFault, isPassing } from "./errors";
import { currentHistoryId, getMessage, getMessageStart, messagesSince, searchMessages, type ReadMail } from "./gmail";
import { matchMail, worthSuggesting, type MatchableApplication } from "./matching";
import { parseAddress, stripQuoted } from "./mime";

// The inbox check (E15-3): new mail since the last check, matched to
// applications, kept, and read by the AI. A plain timer in this process,
// like the nightly backups, so it's only safe with a single instance.

/** Mail is kept up to this length. */
const MAX_BODY = 20_000;
/**
 * The first check looks back to a day before the oldest application, since
 * an answer to it can be that old: at least and at most this many days.
 */
const FIRST_LOOK_DAYS = 21;
const FIRST_LOOK_MAX_DAYS = 180;
/** …through at most this many messages, the newest. */
const FIRST_LOOK_MAX = 5000;
/** Messages are fetched and gone through this many at a time, so a long first look doesn't hold them all at once. */
const BATCH = 100;
const DAY_MS = 24 * 60 * 60_000;
/**
 * A message Google keeps back is asked for whole at this many checks, over
 * at least this long, before the check settles for its start.
 */
const STUCK_CHECKS = 5;
const STUCK_FOR_MS = 3 * 60 * 60_000;
/** Longer than the first check looks back, so a message given up on is never asked for again. */
const STUCK_KEPT_MS = 30 * 24 * 60 * 60_000;
/** Gmail's tabs for mail that's never about an application, and drafts, which weren't sent. */
const NOISE_LABELS = ["CATEGORY_PROMOTIONS", "CATEGORY_SOCIAL", "CATEGORY_FORUMS", "SPAM", "TRASH", "CHAT", "DRAFT"];

export const questionsSchema = z.array(z.string());

async function matchables(): Promise<MatchableApplication[]> {
  // Agent drafts waiting for review were never sent: no reply can be about them (#195).
  const applications = await prisma.application.findMany({
    where: { archivedAt: null, awaitingReview: false },
    select: {
      id: true,
      company: true,
      status: true,
      postingText: true,
      updatedAt: true,
      documents: { where: { kind: DocumentKind.EMAIL }, select: { units: true } },
    },
  });
  return applications.map(({ documents, ...application }) => {
    const units = unitsSchema.safeParse(documents[0]?.units);
    return { ...application, emailTo: units.success ? emailParts(units.data).to : "" };
  });
}

async function knownThreads(): Promise<Map<string, string>> {
  const [linked, sent] = await Promise.all([
    prisma.emailMessage.findMany({ where: { applicationId: { not: null } }, select: { threadId: true, applicationId: true }, distinct: ["threadId"] }),
    prisma.application.findMany({ where: { emailThreadId: { not: null } }, select: { id: true, emailThreadId: true } }),
  ]);
  // Mail already linked comes last, so a thread moved to another
  // application by hand (public #134) stays there, even the one it was sent from.
  return new Map([
    ...sent.map((entry) => [entry.emailThreadId!, entry.id] as const),
    ...linked.map((entry) => [entry.threadId, entry.applicationId!] as const),
  ]);
}

export type SyncResult = {
  fetched: number;
  kept: number;
  read: number;
  /** Messages Google wouldn't give this time; the next check tries them again (public issue 68). */
  unread: number;
};

/**
 * One check. Returns what it did; a failure is kept on the account, so
 * Settings can show it, and cleared by the next success.
 */
export async function syncInbox({ signal, notify = false, now = new Date() }: { signal?: AbortSignal; notify?: boolean; now?: Date } = {}): Promise<SyncResult> {
  const [account, settings] = await Promise.all([loadGoogleAccount(), loadSettings()]);
  if (!account) throw new GoogleError("not-connected", "Connect your Google account in Settings → Google first.");
  // Kept whether or not the check gets through, so a message's failed checks are counted either way.
  const stuck: Stuck = Object.fromEntries(Object.entries(settings.gmailStuck).filter(([, entry]) => now.getTime() - Date.parse(entry.since) < STUCK_KEPT_MS));
  const stuckBefore = JSON.stringify(settings.gmailStuck);
  const keepStuck = () => (JSON.stringify(stuck) === stuckBefore ? Promise.resolve() : saveSettings({ gmailStuck: stuck }));
  try {
    const result = await runSync(account.historyId, account.email, settings.gmailScope, stuck, now, signal);
    // The scheduled check says who replied, about which application, never what they wrote (E26-6).
    if (notify) await notifyReplies(result.replies);
    const { unread } = result.counts;
    const { leftOut } = result;
    const problem =
      [
        unread ? `${unread} ${unread === 1 ? "message" : "messages"} couldn't be read from Gmail. The next check tries again.` : "",
        // Said once: the next check that works clears it.
        leftOut ? `${leftOut} ${leftOut === 1 ? "message" : "messages"} couldn't be read from Gmail after several tries and ${leftOut === 1 ? "was" : "were"} left out. Look in Gmail for ${leftOut === 1 ? "it" : "them"}.` : "",
      ]
        .filter(Boolean)
        .join(" ") || null;
    await keepStuck();
    await prisma.googleAccount.update({ where: { id: account.id }, data: { lastSyncAt: new Date(), syncProblem: problem, historyId: result.historyId } });
    return result.counts;
  } catch (error) {
    logServerError("inbox check", error instanceof GoogleError && error.detail ? new GoogleError(error.problem, `${error.message} (${error.detail})`) : error);
    const message = error instanceof GoogleError ? error.message : "The inbox check failed. It tries again on its own.";
    await prisma.googleAccount.updateMany({ where: { id: account.id }, data: { syncProblem: message } }).catch(() => {});
    await keepStuck().catch(() => {});
    throw error;
  }
}

type Stuck = SettingsData["gmailStuck"];

/**
 * Reads the mail added since `historyId`, and the messages Google wouldn't
 * give at earlier checks. `stuck` is changed in place: those it still won't.
 */
async function runSync(historyId: string | null, ownAddress: string, scope: "known" | "all", stuck: Stuck, now: Date, signal?: AbortSignal) {
  let ids: string[];
  let next: string;
  const since = historyId ? await messagesSince(historyId, signal) : null;
  if (since) {
    ids = since.ids;
    next = since.historyId;
  } else {
    // First check, or Gmail forgot where the last one was: look back as far as an answer can be.
    next = await currentHistoryId(signal);
    const from = await firstLookFrom(now);
    ids = await searchMessages(`after:${Math.floor(from.getTime() / 1000)} -in:chats -category:promotions -category:social`, { max: FIRST_LOOK_MAX, signal });
    // How far and how much, for the server log: a long look takes minutes.
    logServerWarning("inbox check", `First look: ${ids.length} messages since ${from.toISOString().slice(0, 10)}`);
  }

  // The history moves on whatever Google refuses, and the refused messages
  // are asked for again by name. Holding the history back for them meant
  // going through the same mail at every check: after a first look, that
  // long run met Gmail's rate limit each time, which held the history back
  // again.
  ids = [...new Set([...ids, ...Object.keys(stuck)])];

  const seen = new Set((await prisma.emailMessage.findMany({ where: { gmailId: { in: ids } }, select: { gmailId: true } })).map((entry) => entry.gmailId));
  const fresh = ids.filter((id) => !seen.has(id) && !stuck[id]?.gaveUp);
  const counts: SyncResult = { fetched: fresh.length, kept: 0, read: 0, unread: 0 };
  /** Messages given up on at this check, with nothing of them kept. */
  let leftOut = 0;
  if (fresh.length === 0) return { historyId: next, counts, replies: [] as string[], leftOut };

  const [applications, threads, aiReady] = await Promise.all([matchables(), knownThreads(), isAiConfigured()]);
  const kept: { id: string; tentative: boolean }[] = [];
  // Threads linked by the company's domain or name, not by a thread Dossier
  // wrote in: the AI checks that their mail is about the application (public issue 65).
  const tentative = new Set<string>();
  // Oldest first, so a thread's first mail links it for the ones after: the
  // history lists them that way, a search the newest first, so its last
  // batch goes first.
  const batches: string[][] = [];
  for (let at = 0; at < fresh.length; at += BATCH) batches.push(fresh.slice(at, at + BATCH));
  if (!since) batches.reverse();
  for (const batch of batches) {
    const mails: ReadMail[] = [];
    for (const id of batch) {
      try {
        const mail = await getMessage(id, signal);
        delete stuck[id];
        if (mail) mails.push(mail);
      } catch (error) {
        // A message Google won't give right now, even asked again, doesn't stop
        // the check: the rest is read, and the message is kept in mind, to be
        // asked for again next time (public issue 68).
        if (!isPassing(error)) throw error;
        // Which message and Google's answer, for the server log: Settings only says how many.
        logServerWarning("inbox check", `Gmail wouldn't give a message (${refusal(error)})`);
        const entry = { failures: (stuck[id]?.failures ?? 0) + 1, since: stuck[id]?.since ?? now.toISOString() };
        stuck[id] = entry;
        if (entry.failures < STUCK_CHECKS || now.getTime() - Date.parse(entry.since) < STUCK_FOR_MS) {
          counts.unread++;
          continue;
        }
        // Refused at every check for hours: the message won't come whole. Its
        // headers and first words are kept instead, so a reply still shows up.
        try {
          const start = await getMessageStart(id, signal);
          if (start) mails.push(start);
          logServerWarning("inbox check", `Gave up on a whole message after ${entry.failures} checks; kept its beginning (${id})`);
        } catch (again) {
          if (!isPassing(again)) throw again;
          // A pause Google asks for even here says nothing about the message: it's asked for again.
          if (!isGoogleFault(again)) {
            counts.unread++;
            continue;
          }
          leftOut++;
          logServerWarning("inbox check", `Gave up on a message after ${entry.failures} checks; left it out (${refusal(again)})`);
        }
        stuck[id] = { ...entry, gaveUp: true };
      }
    }
    mails.sort((a, b) => a.date.getTime() - b.date.getTime());

    for (const mail of mails) {
      const from = parseAddress(mail.from);
      const outgoing = mail.labels.includes("SENT") || from.address === ownAddress.toLowerCase();
      if (mail.labels.some((label) => NOISE_LABELS.includes(label))) continue;
      const match = matchMail({ threadId: mail.threadId, fromName: from.name, fromAddress: from.address, subject: mail.subject }, applications, threads);
      // Your own mail only counts in a thread Dossier knows; other mail by the setting.
      if (!match && (outgoing || scope === "known" || !mail.labels.includes("INBOX"))) continue;
      if (outgoing && match?.by !== "thread") continue;
      if (match && match.by !== "thread") tentative.add(mail.threadId);

      const created = await prisma.emailMessage.upsert({
        where: { gmailId: mail.id },
        create: {
          gmailId: mail.id,
          threadId: mail.threadId,
          applicationId: match?.applicationId ?? null,
          direction: outgoing ? EmailDirection.OUTGOING : EmailDirection.INCOMING,
          fromName: from.name,
          fromAddress: from.address,
          toAddress: mail.to,
          subject: mail.subject,
          messageId: mail.messageId,
          body: stripQuoted(mail.text).slice(0, MAX_BODY),
          sentAt: mail.date,
          // Your own messages need no answer.
          handledAt: outgoing ? mail.date : null,
        },
        update: {},
      });
      if (match) threads.set(mail.threadId, match.applicationId);
      counts.kept++;
      if (!outgoing) kept.push({ id: created.id, tentative: Boolean(match) && tentative.has(mail.threadId) });
    }
  }

  if (aiReady) {
    for (const { id, tentative } of kept) {
      if (signal?.aborted) break;
      try {
        await readReply(id, signal, { tentative });
        counts.read++;
      } catch (error) {
        // Left unread; "Read again" in the inbox tries once more.
        logServerError("reading a reply", error);
      }
    }
  }
  // Replies about an application, for "A reply arrived" (E26-6).
  return { historyId: next, counts, replies: kept.map((entry) => entry.id), leftOut };
}

/** Where the first look starts: a day before the oldest application that isn't archived, within the limits. */
async function firstLookFrom(now: Date): Promise<Date> {
  const oldest = (await prisma.application.aggregate({ where: { archivedAt: null }, _min: { createdAt: true } }))._min.createdAt;
  const least = now.getTime() - FIRST_LOOK_DAYS * DAY_MS;
  const most = now.getTime() - FIRST_LOOK_MAX_DAYS * DAY_MS;
  return new Date(Math.max(most, Math.min(least, oldest ? oldest.getTime() - DAY_MS : least)));
}

/** Google's answer to a refused request, as the log has it: the path, with the message's Gmail id, and the status. */
const refusal = (error: unknown) => (error instanceof GoogleError && error.detail) || "no answer";

/** "A reply arrived" for each kept reply still linked to an application once read: who, and about which. */
async function notifyReplies(ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  const replies = await prisma.emailMessage.findMany({
    where: { id: { in: [...ids] }, applicationId: { not: null }, direction: EmailDirection.INCOMING },
    select: { fromName: true, fromAddress: true, application: { select: { id: true, title: true, role: true, company: true } } },
  });
  for (const reply of replies) {
    if (!reply.application) continue;
    const { id, title, role, company } = reply.application;
    await emit("reply.arrived", { applicationId: id, from: reply.fromName.trim() || reply.fromAddress, title: role.trim() || title.trim() || "your application", company: company.trim() });
  }
}

/**
 * Has the AI read a kept mail: what it is, what it asks, and the status it
 * suggests. A mail linked by the company's domain or name only (`tentative`)
 * that's clearly about something else, another position or no application
 * at all, is unlinked with the rest of its thread, to wait for a look
 * (public issue 65).
 */
export async function readReply(emailId: string, signal?: AbortSignal, { tentative = false }: { tentative?: boolean } = {}): Promise<void> {
  const email = await prisma.emailMessage.findUniqueOrThrow({
    where: { id: emailId },
    include: { application: { select: { company: true, role: true, status: true } } },
  });
  const [provider, options, settings] = await Promise.all([getAiProvider(), loadTaskOptions(), loadSettings()]);
  const { data, promptVersion } = await classifyReply(
    provider,
    {
      from: [email.fromName, `<${email.fromAddress}>`].filter(Boolean).join(" "),
      subject: email.subject,
      body: email.body,
      sentAt: email.sentAt,
      // Never the server's own zone: in a container that's UTC, which read "13:00" two hours off.
      timeZone: settings.workTimeZone ?? (await lastKnownTimeZone()),
      application: email.application ? [email.application.role, email.application.company].filter(Boolean).join(" at ") : null,
    },
    { ...options, signal },
  );
  const current = email.application?.status ?? ApplicationStatus.SENT;
  const unlink = tentative && email.applicationId !== null && data.unrelated;
  // One suggestion per application, the newest mail's (#358): this one replaces older ones, and a newer one wins over it.
  const suggests = !unlink && email.application !== null && worthSuggesting(current, data.suggestedStatus);
  const newerSuggestion =
    suggests && email.applicationId
      ? await prisma.emailMessage.count({ where: { applicationId: email.applicationId, id: { not: emailId }, suggestedStatus: { not: null }, sentAt: { gt: email.sentAt } } })
      : 0;
  const suggested = suggests && newerSuggestion === 0 ? data.suggestedStatus : null;
  await prisma.$transaction([
    prisma.emailMessage.update({
      where: { id: emailId },
      data: {
        ...(unlink ? { applicationId: null } : {}),
        kind: data.kind,
        summary: data.summary,
        questions: data.questions,
        suggestedStatus: suggested,
        confirmedAt: data.confirmedAt,
        classifiedWith: promptVersion,
        // Acknowledgements and rejections need no answer.
        ...(data.kind === "ACKNOWLEDGEMENT" || data.kind === "REJECTION" ? { handledAt: new Date() } : {}),
      },
    }),
    // An offer fills in the application's, unless it has one already (E30-7).
    ...(data.offer && email.applicationId && !unlink
      ? [prisma.offer.upsert({ where: { applicationId: email.applicationId }, create: { applicationId: email.applicationId, ...data.offer, fromEmailId: emailId }, update: {} })]
      : []),
    ...(suggested && email.applicationId
      ? [prisma.emailMessage.updateMany({ where: { applicationId: email.applicationId, id: { not: emailId }, suggestedStatus: { not: null } }, data: { suggestedStatus: null } })]
      : []),
    // The thread was linked through this mail, so the rest of it goes with it.
    ...(unlink ? [prisma.emailMessage.updateMany({ where: { threadId: email.threadId, applicationId: email.applicationId }, data: { applicationId: null, suggestedStatus: null } })] : []),
  ]);
}

const globalForSync = globalThis as unknown as { inboxTimer?: ReturnType<typeof setTimeout>; inboxRunning?: boolean };

/** One scheduled check: interviews changed in Google Calendar, then new mail while reading is on. */
async function scheduledCheck(): Promise<void> {
  if (globalForSync.inboxRunning) return;
  const [connection, settings] = await Promise.all([googleConnection(), loadSettings()]);
  // Not while Google refuses the saved access: each check would only fail again (#136).
  if (connection.status !== "connected" || connection.signInProblem) return;
  globalForSync.inboxRunning = true;
  try {
    // Interviews moved or deleted in Google Calendar, whether or not mail is read.
    await pullInterviewEvents().catch((error) => logServerError("calendar check", error));
    if (connection.canRead && settings.gmailRead) await syncInbox({ notify: true });
  } finally {
    globalForSync.inboxRunning = false;
  }
}

/** Runs a check now unless one is running; for "Check now". */
export async function checkInboxNow(): Promise<SyncResult | null> {
  if (globalForSync.inboxRunning) return null;
  globalForSync.inboxRunning = true;
  try {
    return await syncInbox();
  } finally {
    globalForSync.inboxRunning = false;
  }
}

/** The first check after a start, rather than a whole interval later: the computer may have been off (#325). */
const FIRST_CHECK_AFTER_MS = 60_000;

/** Starts the inbox timer, once per process (dev reloads keep the one they have). */
export function startInboxSchedule(): void {
  if (globalForSync.inboxTimer) return;
  const schedule = async (first = false) => {
    const minutes = (await loadSettings().catch(() => null))?.gmailInterval ?? 10;
    globalForSync.inboxTimer = setTimeout(
      () => {
        void scheduledCheck()
          .catch(() => {})
          .finally(() => void schedule());
      },
      first ? FIRST_CHECK_AFTER_MS : minutes * 60_000,
    );
    globalForSync.inboxTimer.unref?.();
  };
  void schedule(true);
}
