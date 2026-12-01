import type { BbPluginApi, PluginTurnFailedEvent } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { BotStore } from "./bot-store";
import { archivedThreadIds, existingThreadIds, listAllThreads, resolveThreadBot, sendFromThread } from "./messaging";

// provider-retry records its decision on every failed turn, after queuing any retry. Its docs ask a plugin that
// acts on a failure to wait up to a minute for that decision first.
const DECISION_WAIT_MS = 60_000;
const DECISION_POLL_MS = 2_000;
const decisionSchema = z.object({ requestId: z.string() }).passthrough().nullable();

// Threads whose notice is being worked out now, so the event and the sweep never report one failure twice.
const inFlight = new Set<string>();

async function waitForRetryDecision(bb: BbPluginApi, threadId: string, requestId: string): Promise<void> {
  const deadline = Date.now() + DECISION_WAIT_MS;
  for (;;) {
    try {
      const decision = await bb.sdk.plugins.callRpc({
        pluginId: "provider-retry",
        method: "decision.get",
        input: { threadId },
        outputSchema: decisionSchema,
      });
      if (decision?.requestId === requestId) return;
    } catch {
      // Not answering yet, or not installed: wait out the deadline either way, so a slow answer is not taken for
      // "no retry". The queue read below still sees any retry another plugin queued.
    }
    if (Date.now() >= deadline) return;
    await new Promise((resolve) => setTimeout(resolve, DECISION_POLL_MS));
  }
}

// The thread whose message started the failed turn, walking a retry back to the request it re-runs.
async function failedTurnSender(bb: BbPluginApi, threadId: string): Promise<string | null> {
  const requests = await bb.sdk.threads.events.list({ threadId, types: ["client/turn/requested"], order: "desc", limit: "50" });
  const data = (row: (typeof requests)[number] | undefined) =>
    row?.type === "client/turn/requested" ? (row.data as { requestId: string; senderThreadId: string | null; retryOfRequestId?: string }) : null;
  const failed = data(requests[0]);
  if (!failed) return null;
  if (!failed.retryOfRequestId) return failed.senderThreadId;
  return data(requests.find((row) => data(row)?.requestId === failed.retryOfRequestId))?.senderThreadId ?? null;
}

async function failureText(bb: BbPluginApi, threadId: string): Promise<string> {
  // A provider's failure is recorded as provider/error, BB's own as system/error.
  const [latest] = await bb.sdk.threads.events.list({ threadId, types: ["system/error", "provider/error"], order: "desc", limit: "1" });
  if (latest?.type === "provider/error") return `${latest.data.message}${latest.data.detail ? `: ${latest.data.detail}` : ""}`;
  if (latest?.type === "system/error") return `${latest.data.message}${latest.data.code ? ` (${latest.data.code})` : ""}`;
  return "no error message recorded";
}

// Reports a bot thread that stopped in error with no retry pending: to the thread that sent the failed turn's
// message, and to the coordinator when the thread is a Special thread or no thread sent it. Once per failure:
// a retry that fails again is not reported until the thread completes a turn (see clearFailureNotices).
export async function noticeFailedThread(
  bb: BbPluginApi,
  store: BotStore,
  threadId: string,
  publish: () => void,
  failure?: Pick<PluginTurnFailedEvent, "requestId">,
): Promise<void> {
  if (inFlight.has(threadId) || store.failureNoticed(threadId)) return;
  inFlight.add(threadId);
  try {
    if (failure) await waitForRetryDecision(bb, threadId, failure.requestId);
    const thread = await bb.sdk.threads.get({ threadId });
    if (thread.status !== "error" || thread.archivedAt !== null || thread.deletedAt !== null) return;
    // A queued retry runs on its own; if it fails, its failure comes back here.
    if ((await bb.sdk.threads.queuedMessages.list({ threadId })).some((row) => row.payload.kind === "retry")) return;
    const owner = await resolveThreadBot(bb, store, threadId, publish);
    if (!owner) {
      // No bot's thread: nothing to report, and recorded so the sweep does not read it again every tick.
      store.noteFailureNotice(threadId);
      return;
    }
    const special = store.getSpecialThread(threadId);
    // A sender archived or deleted since cannot act on it; the coordinator is told instead.
    let sender = await failedTurnSender(bb, threadId);
    if (sender && (!(await existingThreadIds(bb, [sender])).has(sender) || (await archivedThreadIds(bb, [sender])).has(sender))) sender = null;
    const coordinators = special || !sender ? coordinatorThreads(store, threadId, sender) : [];
    const recipients = [...new Set([...(sender ? [sender] : []), ...coordinators])].filter((id) => id !== threadId);
    if (recipients.length === 0) {
      // Recorded, so the sweep does not look again every tick; the next failure after a completed turn is reported.
      bb.log.warn(`failure notice: no thread to tell that ${threadId} stopped in error`);
      store.noteFailureNotice(threadId);
      return;
    }
    const label = special ? `the **${special.name}** Special thread (${threadId})` : `thread ${threadId}`;
    const text = [
      `**Project Bots notice:** ${label} of ${owner.bot.name} stopped in status error, and no automatic retry is pending.`,
      `Error: ${await failureText(bb, threadId)}`,
      `Retry it with \`bb thread retry ${threadId}\` once the cause is cleared (inspect it first with \`bb thread show ${threadId}\`). A retry can fail again while the provider's quota or outage lasts. This failure is reported once: a retry that fails again is not reported until the thread completes a turn.`,
    ].join("\n\n");
    const sent = await Promise.allSettled(
      recipients.map((recipient) => sendFromThread(bb, { threadId: recipient, input: [{ type: "text", text, mentions: [] }] })),
    );
    sent.forEach((result, i) => {
      if (result.status === "rejected") bb.log.warn(`failure notice: could not tell ${recipients[i]} about ${threadId}: ${String(result.reason)}`);
    });
    // Unsent, it stays unreported and the next sweep tries again.
    if (sent.some((result) => result.status === "fulfilled")) store.noteFailureNotice(threadId);
  } finally {
    inFlight.delete(threadId);
  }
}

// The coordinator that assigned the thread (or its sender) work, else every coordinator bot's routing thread.
function coordinatorThreads(store: BotStore, threadId: string, sender: string | null): string[] {
  const assigned = store.assignedBy(threadId) ?? (sender ? store.assignedBy(sender) : null);
  if (assigned) return [assigned.threadId];
  return store.listUnaffiliatedBots().flatMap((bot) => store.routingThreadId(bot.id) ?? []);
}

// The sweep's backstop for failures the event missed (the plugin was down), and the reset of notices for
// threads that completed a turn, or were archived, without the plugin seeing it. A thread running a retry keeps
// its notice, so the retry failing again is not reported twice.
export async function noticeFailedThreads(bb: BbPluginApi, store: BotStore, publish: () => void): Promise<void> {
  const live = new Map((await listAllThreads(bb, { archived: false, includeHidden: true })).map((thread) => [thread.id, thread.status]));
  store.clearFailureNotices(store.failureNoticeThreadIds().filter((id) => !live.has(id) || live.get(id) === "idle"));
  for (const [threadId, status] of live) {
    if (status !== "error") continue;
    try {
      await noticeFailedThread(bb, store, threadId, publish);
    } catch (error) {
      bb.log.warn(`failure notice: ${threadId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
