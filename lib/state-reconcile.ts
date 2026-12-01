import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { BotStore } from "./bot-store";
import type { createInboxService } from "./inbox-server";
import { archivedThreadIds, existingThreadIds } from "./messaging";

type Inbox = Pick<ReturnType<typeof createInboxService>, "openQuestionThreadIds" | "dismissThreadQuestions">;

// BB has no project.deleted event and may not send thread.deleted for every thread a deletion takes with
// it, so this pass drops the state and open Inbox questions of threads that no longer exist, the routing
// entries of archived threads, and the compaction backups of bots whose file is gone. IDs are taken
// before the reads: a thread ID the host no longer has cannot come back. Fails closed: when any
// read fails it throws before forgetting anything.
// shortcut: every tick re-reads every thread ID the state names (per 200 IDs: one or two listings, and
// one more read for the ones both leave out); keep a last-checked mark per ID if the host's request
// count shows up.
// Bot state of a deleted project stays (its pin, last use, Dream time): a project bot's ID is its path's
// hash and comes back with a project added at that path, so no read tells that a bot is gone, and
// forgetting a live bot's pin would let the sweep delete its project.
export async function reconcileState(bb: BbPluginApi, store: BotStore, inbox: Inbox): Promise<boolean> {
  store.pruneOrphanBackups();
  const threadIds = [...new Set([...store.referencedThreadIds(), ...inbox.openQuestionThreadIds()])];
  if (threadIds.length === 0) return false;
  const existing = await existingThreadIds(bb, threadIds);
  // Catches archives whose thread.archived event the plugin missed (it was down or not yet installed).
  // Unlike a deleted thread, an archived one can come back: unarchived and viewed during this pass, it loses
  // its routing entry, and messages to its bot go to the bot's newest thread until the user views it again.
  const archivedRouting = await archivedThreadIds(bb, store.routingThreadIds());
  const gone = threadIds.filter((id) => !existing.has(id));
  // Inbox first, in one transaction: if it fails, nothing is dismissed or forgotten and the next tick retries.
  inbox.dismissThreadQuestions(gone);
  const forgotten = store.forgetState({ threadIds: gone });
  return store.forgetRoutingTo([...archivedRouting]) || forgotten;
}
