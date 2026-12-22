import type { Metadata } from "next";

import { isAiConfigured } from "@/lib/ai/config";
import { googleConnection } from "@/lib/google/account";
import { applicationChoices, loadInbox, loadOutcomes } from "@/lib/google/inbox-data";
import { loadSettings } from "@/lib/settings-data";
import { userTimeZone } from "@/lib/time-zone";

import { InboxScreen } from "./inbox-screen";

export const metadata: Metadata = { title: "Inbox" };

/**
 * Employers' replies from Gmail (E15-3): the ones waiting for an answer,
 * mail that couldn't be linked to an application, and recent updates.
 * The jobauto fork shows the replies that are an answer first: positive
 * ones and rejections, then everything else.
 */
export default async function InboxPage() {
  const [inbox, outcomes, connection, settings, aiReady, timeZone, applications] = await Promise.all([
    loadInbox(),
    loadOutcomes(),
    googleConnection(),
    loadSettings(),
    isAiConfigured(),
    userTimeZone(),
    applicationChoices(),
  ]);
  return (
    <InboxScreen
      inbox={inbox}
      outcomes={outcomes}
      connected={connection.status === "connected" && connection.canRead && settings.gmailRead}
      configured={connection.status !== "not-configured"}
      lastSync={connection.status === "connected" ? connection.lastSyncAt : null}
      problem={connection.status === "connected" ? connection.syncProblem : null}
      aiReady={aiReady}
      timeZone={timeZone}
      applications={applications}
    />
  );
}
