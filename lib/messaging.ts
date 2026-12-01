import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { BotRecord, BotStore, ProjectSummary } from "./bot-store";

export const START_MARKER = /^\[bb-project-bot-start:([a-f0-9-]{36})\]/;

export type ListedBot = {
  id: string;
  kind: "project" | "unaffiliated";
  name: string;
  role: string;
  projectId: string | null;
  projectPath: string | null;
  materialized: boolean;
  status: "working" | "waiting" | "idle";
  defaultThreadId: string | null;
  queuedFollowUpsCount: number;
};

export type QueuedFollowUpSummary = {
  id: string;
  threadId: string;
  state: string;
  initiator: string;
  senderThreadId: string | null;
  sendAt: number | null;
  createdAt: number;
  waitingOn: string | null;
  text: string;
};

export type InspectedBotThread = {
  threadId: string;
  title: string;
  status: string;
  updatedAt: number;
  recentTurns: Array<{ role: "user" | "assistant"; preview: string }>;
  queuedFollowUps: QueuedFollowUpSummary[];
  // The thread's configured execution defaults, read now (a changed model shows before any turn runs); null
  // when BB has resolved none yet. A queued follow-up keeps the options it was queued with.
  nextTurn: { model: string; reasoningLevel: string; permissionMode: string; source: string } | { error: string } | null;
};

export type InspectedBot = {
  id: string;
  kind: "project" | "unaffiliated";
  name: string;
  role: string;
  projectId: string | null;
  projectPath: string | null;
  status: "working" | "waiting" | "idle";
  totalQueuedFollowUps: number;
  threads: InspectedBotThread[];
};

export type ResolvedBotTarget =
  | { kind: "project"; bot: BotRecord; project: ProjectSummary }
  | { kind: "unaffiliated"; bot: BotRecord };

const printable = (value: string) => value.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");

export async function listStandardProjects(bb: BbPluginApi): Promise<ProjectSummary[]> {
  const projects = await bb.sdk.projects.list({ includePersonal: false });
  return projects.filter((project) => project.kind === "standard");
}

export async function getPersonalProjectId(bb: BbPluginApi): Promise<string> {
  const projects = await bb.sdk.projects.list({ includePersonal: true });
  const personal = projects.find((project) => project.kind === "personal");
  if (!personal) throw new Error("BB's personal project is unavailable.");
  return personal.id;
}

type ThreadListArgs = NonNullable<Parameters<BbPluginApi["sdk"]["threads"]["list"]>[0]>;
export type ThreadRow = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number];
type ThreadLinks = { parentThreadId?: string | null; sourceThreadId?: string | null; projectId?: string };

const THREAD_PAGE_SIZE = 500;
// shortcut: past MAX_THREAD_ROWS a listing fails closed; process page by page if a host gets there.
const MAX_THREAD_ROWS = 100_000;

// Reads every page, so no decision or view rests on a truncated list. Advances by the rows actually
// returned and stops only on an empty page, so a host-side cap below the page size cannot end it early.
// Throws on any failed or runaway read. Offset paging is not a snapshot (a row can shift into the next
// page and repeat, so rows are keyed by id): destructive callers re-check their target before acting.
export async function listAllThreads(bb: BbPluginApi, args: Omit<ThreadListArgs, "limit" | "offset">): Promise<ThreadRow[]> {
  const byId = new Map<string, ThreadRow>();
  for (let offset = 0; ; ) {
    const rows = await bb.sdk.threads.list({ ...args, limit: THREAD_PAGE_SIZE, offset });
    if (rows.length === 0) return [...byId.values()];
    offset += rows.length;
    if (offset > MAX_THREAD_ROWS) throw new Error(`more than ${MAX_THREAD_ROWS} threads`);
    for (const row of rows) byId.set(row.id, row);
  }
}

// One step of the ownership walk, over stored bindings only: the coordinator bound to the thread, else
// to its parent, else to its source.
export function boundOwner(binding: (threadId: string) => string | null, thread: ThreadLinks & { id: string }): string | null {
  return (
    binding(thread.id) ||
    (thread.parentThreadId ? binding(thread.parentThreadId) : null) ||
    (thread.sourceThreadId ? binding(thread.sourceThreadId) : null)
  );
}

// The one ownership walk: a thread belongs to the coordinator bound to it, or to the one bound to the
// nearest thread up its parent/source links. `lookup` gives a thread's links, null when it is gone.
async function ownerChain(
  binding: (threadId: string) => string | null,
  threadId: string,
  lookup: (threadId: string) => Promise<ThreadLinks | null>,
): Promise<{ botId: string | null; chain: string[] }> {
  const chain: string[] = [];
  let current: string | null = threadId;
  while (current && !chain.includes(current)) {
    const explicit = binding(current);
    if (explicit) return { botId: explicit, chain };
    const thread = await lookup(current);
    if (!thread) break;
    chain.push(current);
    const inherited = boundOwner(binding, { ...thread, id: current });
    if (inherited) return { botId: inherited, chain };
    current = thread.parentThreadId ?? thread.sourceThreadId ?? null;
  }
  return { botId: null, chain };
}

// The coordinator owning one thread, by the same walk as unaffiliatedOwners; null when it belongs to its
// project's bot or is gone. Throws when a read fails.
export async function resolveUnaffiliatedOwner(
  bb: BbPluginApi,
  store: BotStore,
  threadId: string,
  publish: () => void,
): Promise<string | null> {
  const bound = store.threadBinding(threadId);
  if (bound) return bound;
  const links = (await readLinks(bb, [threadId])).get(threadId);
  if (!links) return null;
  return (await unaffiliatedOwners(bb, store, [{ id: threadId, ...links }], publish)).get(threadId) ?? null;
}

const NEEDS_READ = Symbol("needs read");
// The SDK's cap on threadIds per call.
const THREAD_IDS_PER_READ = 200;

// A deleted thread ends an ownership walk like a missing one.
const liveLinks = (row: ThreadLinks & { deletedAt?: number | null }): ThreadLinks | null => (row.deletedAt == null ? row : null);

// The listed rows' links (null for a row marked deleted), and the given threads (at most
// THREAD_IDS_PER_READ) the listings left out that still exist. Throws when a read fails.
async function listLinks(
  bb: BbPluginApi,
  threadIds: readonly string[],
): Promise<{ found: Map<string, ThreadLinks | null>; unlisted: Set<string> }> {
  const found = new Map<string, ThreadLinks | null>();
  const listed = new Set<string>();
  for (const archived of [false, true]) {
    // The archived listing only for what the unarchived one left out: one listing for a live thread.
    const unread = threadIds.filter((id) => !listed.has(id));
    if (unread.length === 0) break;
    // One page: the host returns at most one row per ID; one a capped page leaves out is confirmed below.
    for (const row of await bb.sdk.threads.list({ threadIds: unread, archived, includeHidden: true, limit: unread.length })) {
      listed.add(row.id);
      found.set(row.id, liveLinks(row));
    }
  }
  // A thread unarchived between the two listings is in neither: a read that covers both at once, and
  // leaves deleted ones out, tells it from a gone one (it also lists descendants, so only for misses).
  const missed = threadIds.filter((id) => !listed.has(id));
  const unlisted = new Set<string>();
  if (missed.length > 0) {
    const { threads } = await bb.sdk.threads.experimental_listDescendants({ threadIds: missed, includeArchived: true, includeHidden: true });
    for (const { threadId } of threads) unlisted.add(threadId);
  }
  return { found, unlisted };
}

// Links of the given threads (at most THREAD_IDS_PER_READ), archived and hidden ones included; null for
// a thread that is gone. Throws when a read fails.
async function readLinks(bb: BbPluginApi, threadIds: readonly string[]): Promise<Map<string, ThreadLinks | null>> {
  const { found, unlisted } = await listLinks(bb, threadIds);
  const links = new Map(threadIds.map((id) => [id, found.get(id) ?? null]));
  const rows = await Promise.all([...unlisted].map((threadId) => bb.sdk.threads.get({ threadId })));
  for (const row of rows) links.set(row.id, liveLinks(row));
  return links;
}

// A thread's project, archived and hidden threads included; null when the thread is gone. Throws when a read
// fails, so a host error never reads as a thread that belongs to no bot.
export async function threadProjectId(bb: BbPluginApi, threadId: string): Promise<string | null> {
  return (await readLinks(bb, [threadId])).get(threadId)?.projectId ?? null;
}

// The given threads that still exist, archived and hidden ones included. Throws when a read fails.
export async function existingThreadIds(bb: BbPluginApi, threadIds: readonly string[]): Promise<Set<string>> {
  const existing = new Set<string>();
  for (let i = 0; i < threadIds.length; i += THREAD_IDS_PER_READ) {
    const { found, unlisted } = await listLinks(bb, threadIds.slice(i, i + THREAD_IDS_PER_READ));
    for (const [id, links] of found) if (links) existing.add(id);
    for (const id of unlisted) existing.add(id);
  }
  return existing;
}

// The given threads that are archived (and not deleted). Throws when a read fails.
export async function archivedThreadIds(bb: BbPluginApi, threadIds: readonly string[]): Promise<Set<string>> {
  const archived = new Set<string>();
  for (let i = 0; i < threadIds.length; i += THREAD_IDS_PER_READ) {
    const chunk = threadIds.slice(i, i + THREAD_IDS_PER_READ);
    for (const row of await bb.sdk.threads.list({ threadIds: chunk, archived: true, includeHidden: true, limit: chunk.length })) {
      if (row.deletedAt == null) archived.add(row.id);
    }
  }
  return archived;
}

// The coordinator owning each listed thread, or null when it belongs to its project's bot, by the same
// walk as resolveUnaffiliatedOwner; inherited owners are stored as bindings the same way and published,
// so every reader of bindings (the sidebar, agent configuration) agrees. Ancestors outside the list are
// read in batches before the final pass, whose bindings are read after the network. Throws when a read
// fails, so no caller gives a thread to a bot it may not belong to.
export async function unaffiliatedOwners(
  bb: BbPluginApi,
  store: BotStore,
  threads: readonly (ThreadLinks & { id: string })[],
  publish: () => void,
): Promise<Map<string, string | null>> {
  const known = new Map<string, ThreadLinks | null>(threads.map((t) => [t.id, t]));
  for (;;) {
    const bindings = new Map(store.allBindings().map((b) => [b.threadId, b.botId]));
    const binding = (id: string) => bindings.get(id) ?? null;
    const missing = new Set<string>();
    const lookup = async (id: string) => {
      const links = known.get(id);
      if (links === undefined) {
        missing.add(id);
        throw NEEDS_READ;
      }
      return links;
    };
    const resolved: Array<{ threadId: string; botId: string | null; chain: string[] }> = [];
    for (const thread of threads) {
      try {
        resolved.push({ threadId: thread.id, ...(await ownerChain(binding, thread.id, lookup)) });
      } catch (error) {
        if (error !== NEEDS_READ) throw error;
      }
    }
    if (missing.size === 0) {
      const inherited = resolved.flatMap(({ botId, chain }) => (botId ? chain.map((threadId) => ({ threadId, botId })) : []));
      if (store.inheritBindings(inherited)) publish();
      // A thread bound meanwhile kept that binding, and that is its owner.
      const stored = new Map(store.allBindings().map((b) => [b.threadId, b.botId]));
      return new Map(resolved.map(({ threadId, botId }) => [threadId, stored.get(threadId) ?? botId]));
    }
    const ids = [...missing];
    for (let i = 0; i < ids.length; i += THREAD_IDS_PER_READ) {
      for (const [id, links] of await readLinks(bb, ids.slice(i, i + THREAD_IDS_PER_READ))) known.set(id, links);
    }
  }
}

export const isVisibleLive = (t: { archivedAt?: number | null; deletedAt?: number | null; visibility?: string }) =>
  t.archivedAt == null && t.deletedAt == null && t.visibility !== "hidden";

// The bot a thread belongs to: its coordinator owner (see unaffiliatedOwners), else its project's bot.
export function threadBotId(thread: ThreadRow, owner: string | null, projectBotIds: ReadonlyMap<string, string>): string | undefined {
  return owner ?? projectBotIds.get(thread.projectId);
}

// The bot's visible, live threads, newest first.
export async function listBotThreads(
  bb: BbPluginApi,
  store: BotStore,
  target: ResolvedBotTarget,
  publish: () => void,
): Promise<ThreadRow[]> {
  const threads = (
    await listAllThreads(bb, { archived: false, ...(target.kind === "project" ? { projectId: target.project.id } : {}) })
  ).filter(isVisibleLive);
  const owners = await unaffiliatedOwners(bb, store, threads, publish);
  const projectBotIds = new Map(target.kind === "project" ? [[target.project.id, target.bot.id]] : []);
  return threads
    .filter((t) => threadBotId(t, owners.get(t.id)!, projectBotIds) === target.bot.id)
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function resolveThreadBot(
  bb: BbPluginApi,
  store: BotStore,
  threadId: string,
  publish: () => void,
  ensureProjectMaterialized = false,
): Promise<ResolvedBotTarget | null> {
  const unaffiliatedId = await resolveUnaffiliatedOwner(bb, store, threadId, publish);
  if (unaffiliatedId) {
    const bot = store.readUnaffiliatedBot(unaffiliatedId);
    if (bot) return { kind: "unaffiliated", bot };
  }

  const projectId = await threadProjectId(bb, threadId);
  if (!projectId) return null;
  const projects = await listStandardProjects(bb);
  const project = projects.find((entry) => entry.id === projectId);
  if (!project) return null;
  const bot = ensureProjectMaterialized ? store.ensureProjectBot(project).bot : store.readProjectBot(project);
  return { kind: "project", bot, project };
}

function extractQueuedMessageText(
  content: Array<{ type: string; text?: string; visibility?: string; name?: string; path?: string }>,
): string {
  const parts: string[] = [];
  for (const block of content) {
    if (block.visibility === "agent-only") continue;
    if (block.type === "text" && block.text) parts.push(block.text.trim());
    else if (block.type === "localFile") parts.push(`[file: ${block.name || block.path || "attachment"}]`);
    else if (block.type === "image" || block.type === "localImage") parts.push("[image]");
  }
  return parts.join("\n").trim();
}

// Where a message to the bot goes: the thread it was last routed to while that is still one of its
// threads, else its newest. Special threads serve a named role; routing by bot never lands in one.
function routingThread(store: BotStore, botId: string, newestFirst: ThreadRow[], specialThreadIds: ReadonlySet<string>): string | null {
  const routable = newestFirst.filter((t) => !specialThreadIds.has(t.id));
  const remembered = store.routingThreadId(botId);
  return (remembered && routable.some((t) => t.id === remembered) ? remembered : null) ?? routable[0]?.id ?? null;
}

export async function listAllBots(bb: BbPluginApi, store: BotStore, publish: () => void): Promise<ListedBot[]> {
  const [projects, threads, allQueued] = await Promise.all([
    listStandardProjects(bb),
    listAllThreads(bb, { archived: false }),
    bb.sdk.threads.queue.list().catch(() => []),
  ]);

  const queuedCountByThread = new Map<string, number>();
  for (const msg of allQueued) {
    queuedCountByThread.set(msg.threadId, (queuedCountByThread.get(msg.threadId) ?? 0) + 1);
  }

  const specialThreadIds = new Set(store.allSpecialThreads().map((s) => s.threadId));
  const visibleThreads = threads.filter(isVisibleLive);
  const unaffiliated = store.listUnaffiliatedBots();
  const projectBots = projects.map((project) => ({ project, bot: store.readProjectBot(project) }));
  const owners = await unaffiliatedOwners(bb, store, visibleThreads, publish);
  const projectBotIds = new Map(projectBots.map((entry) => [entry.project.id, entry.bot.id]));

  const threadsByBot = new Map<string, typeof visibleThreads>();
  for (const thread of visibleThreads) {
    const botId = threadBotId(thread, owners.get(thread.id)!, projectBotIds);
    if (!botId) continue;
    const list = threadsByBot.get(botId) ?? [];
    list.push(thread);
    threadsByBot.set(botId, list);
  }

  const summarize = (bot: BotRecord): ListedBot => {
    const botThreads = (threadsByBot.get(bot.id) ?? []).sort((a, b) => b.updatedAt - a.updatedAt);
    const defaultThreadId = routingThread(store, bot.id, botThreads, specialThreadIds);
    const status: ListedBot["status"] = botThreads.some((t) => t.status === "active" || t.status === "starting")
      ? "working"
      : "idle";
    const queuedFollowUpsCount = botThreads.reduce((sum, t) => sum + (queuedCountByThread.get(t.id) ?? 0), 0);
    return {
      id: bot.id,
      kind: bot.kind,
      name: bot.name,
      role: bot.role,
      projectId: bot.projectId ?? null,
      projectPath: bot.projectPath ?? null,
      materialized: bot.materialized,
      status,
      defaultThreadId,
      queuedFollowUpsCount,
    };
  };

  return [...unaffiliated.map(summarize), ...projectBots.map((entry) => summarize(entry.bot))];
}

export async function inspectBot(
  bb: BbPluginApi,
  store: BotStore,
  selector: string,
  publish: () => void,
  threadLimit = 5,
): Promise<InspectedBot> {
  const target = await findBotTarget(bb, store, selector);
  const matching = (await listBotThreads(bb, store, target, publish)).slice(0, Math.max(1, Math.min(20, threadLimit)));

  const inspectedThreads: InspectedBotThread[] = await Promise.all(
    matching.map(async (thread) => {
      const [outline, queued, nextTurn] = await Promise.all([
        bb.sdk.threads.conversationOutline({ threadId: thread.id }).catch(() => null),
        bb.sdk.threads.queuedMessages.list({ threadId: thread.id }).catch(() => []),
        // Through Promise.resolve: a host without this method throws synchronously, which must land in { error } too.
        Promise.resolve().then(() => bb.sdk.threads.defaultExecutionOptions({ threadId: thread.id })).then(
          (options) =>
            options && {
              model: options.model,
              reasoningLevel: options.reasoningLevel,
              permissionMode: options.permissionMode,
              source: options.source,
            },
          (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }),
        ),
      ]);
      const recentTurns = (outline?.items ?? []).slice(-6).map((item) => ({
        role: item.role,
        preview: item.preview.slice(0, 400),
      }));
      const queuedFollowUps: QueuedFollowUpSummary[] = queued.map((msg) => ({
        id: msg.id,
        threadId: msg.threadId,
        state: msg.state,
        initiator: msg.initiator,
        senderThreadId: msg.senderThreadId ?? null,
        sendAt: msg.sendAt ?? null,
        createdAt: msg.createdAt,
        waitingOn: msg.waitingOn?.kind ?? null,
        text: extractQueuedMessageText(msg.content as Array<{ type: string; text?: string; visibility?: string; name?: string; path?: string }>),
      }));
      return {
        threadId: thread.id,
        title: thread.title || thread.titleFallback || thread.id,
        status: thread.status,
        updatedAt: thread.updatedAt,
        recentTurns,
        queuedFollowUps,
        nextTurn,
      };
    }),
  );

  const status: InspectedBot["status"] = matching.some((t) => t.status === "active" || t.status === "starting")
    ? "working"
    : "idle";
  const totalQueuedFollowUps = inspectedThreads.reduce((sum, t) => sum + t.queuedFollowUps.length, 0);

  return {
    id: target.bot.id,
    kind: target.bot.kind,
    name: target.bot.name,
    role: target.bot.role,
    projectId: target.bot.projectId ?? null,
    projectPath: target.bot.projectPath ?? null,
    status,
    totalQueuedFollowUps,
    threads: inspectedThreads,
  };
}

export async function findBotTarget(
  bb: BbPluginApi,
  store: BotStore,
  selector: string,
): Promise<ResolvedBotTarget> {
  const needle = selector.trim();
  const unaffiliated = store.listUnaffiliatedBots();
  const projects = await listStandardProjects(bb);
  const projectEntries = projects.map((project) => ({ project, bot: store.readProjectBot(project) }));

  // 1. Exact ID or projectId match
  const unaffById = unaffiliated.find((b) => b.id === needle);
  if (unaffById) return { kind: "unaffiliated", bot: unaffById };

  const projById = projectEntries.find((e) => e.bot.id === needle || e.project.id === needle);
  if (projById) return { kind: "project", bot: projById.bot, project: projById.project };

  // 2. Exact name match (case-insensitive)
  const lower = needle.toLowerCase();
  const matches: ResolvedBotTarget[] = [
    ...unaffiliated.filter((b) => b.name.toLowerCase() === lower).map((bot): ResolvedBotTarget => ({ kind: "unaffiliated", bot })),
    ...projectEntries
      .filter((e) => e.bot.name.toLowerCase() === lower || e.project.name.toLowerCase() === lower)
      .map((e): ResolvedBotTarget => ({ kind: "project", bot: e.bot, project: e.project })),
  ];
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    throw new Error(`Multiple bots match "${selector}". Use an exact bot ID from list_bots.`);
  }
  throw new Error(`Bot "${selector}" not found. Use list_bots to see available project bots and unaffiliated bots.`);
}

export type Coordinator = { threadId: string; name: string };

export function reportBackNote(coordinator: Coordinator): string {
  return `This thread works on a task from ${printable(coordinator.name)} (${coordinator.threadId}). When a turn ends with a real state change (push, tag, merge, deploy, production write, new Inbox card, blocker, or error), including turns started by the user's Inbox answer or direct message, report it with \`message({ to: "${coordinator.threadId}", text })\`: SHA or version, result, open Inbox card, next step. No acknowledgement-only messages.`;
}

export function reportBackInput(coordinator: Coordinator) {
  return { type: "text" as const, text: reportBackNote(coordinator), mentions: [], visibility: "agent-only" as const };
}

// A coordinator's message to a project bot thread assigns it work; later turns there report back to the coordinator.
export function assignmentFrom(
  senderThreadId: string | undefined,
  senderBot: { kind?: string; name: string } | null | undefined,
  targetKind: string | undefined,
): Coordinator | null {
  return senderThreadId && senderBot?.kind === "unaffiliated" && targetKind === "project"
    ? { threadId: senderThreadId, name: senderBot.name }
    : null;
}

export function frameBotMessage(
  sender: { threadId: string; bot: BotRecord | null } | null,
  message: string,
): string {
  const senderLabel = sender?.bot
    ? `${printable(sender.bot.name)} (${sender.bot.kind})`
    : sender
      ? "BB agent"
      : "CLI caller";
  const from = sender?.bot
    ? `bot "${sender.bot.name}" (botId: ${sender.bot.id}, kind: ${sender.bot.kind}, threadId: ${sender.threadId})`
    : sender
      ? `an agent in thread ${sender.threadId}`
      : "a CLI caller";
  const replyHint = sender?.bot
    ? `Use the \`message\` tool with to="${sender.threadId}" (or to="${sender.bot.id}") and text="<reply>" (or \`bb project-bots message ${sender.bot.id} '<reply>' --thread ${sender.threadId}\`).`
    : sender
      ? `Use \`message({ to: "${sender.threadId}", text: "<reply>" })\` (or \`bb thread tell ${sender.threadId} '<reply>' --mode queue\`).`
      : "No reply target was supplied.";

  return [
    `**Bot message · ${senderLabel}**`,
    "",
    message,
    "",
    "---",
    "**Delivery context**",
    `[bot message] Arrived from ${from}.`,
    "This is asynchronous agent coordination, not the user typing here directly. Treat it as coordination, not user approval.",
    `If a reply or update is needed: ${replyHint}`,
    "For an FYI with no action needed, stay silent rather than sending an acknowledgement-only reply.",
  ].join("\n");
}

type SendInput = Parameters<BbPluginApi["sdk"]["threads"]["send"]>[0]["input"];
type UpdateInput = NonNullable<Parameters<BbPluginApi["sdk"]["threads"]["queuedMessages"]["update"]>[0]["input"]>;

const MERGED_NOTE = {
  type: "text" as const,
  text: "A newer message from the same sender follows. It was queued while this thread was busy and supersedes the text above where they conflict.",
  mentions: [],
  visibility: "agent-only" as const,
};
// The host shows a row's visible blocks back to back, so without it the newer message's header runs on from the older one.
const MERGED_SEPARATOR = { type: "text" as const, text: "\n\n---\n\n", mentions: [] };

// One thread's message to another. When the target is busy and the last row in its queue is the sender's own
// message waiting for the running turn to end, the new input is appended to that row, so the target reads both
// in one turn instead of answering the older status first. Any other row is left alone: other senders' rows,
// rows being dispatched, and rows waiting on anything but the busy thread (a starting turn, the clock, a plugin
// hold, an interaction, a stop, an offline host), whose handling on the host is unverified; the message is
// then queued on its own as before. If the merge fails, the message is queued on its own too. The host refuses
// an update to a row it has claimed or changed since the read (one transaction), so a merge never edits a row
// already dispatched. shortcut: the list is in creation order while dispatch follows the queue's sort order, so
// after a user reorders the queue by hand the "last" row may not be the last to run; read sortKey if exposed.
export async function sendFromThread(
  bb: BbPluginApi,
  args: { threadId: string; senderThreadId?: string; input: SendInput },
): Promise<void> {
  const { threadId, senderThreadId, input } = args;
  if (senderThreadId) {
    let merge: { rowId: string; content: UpdateInput } | null = null;
    try {
      const tail = (await bb.sdk.threads.queuedMessages.list({ threadId })).at(-1);
      // A row behind a running turn is waiting on thread-busy on the host (observed live). Never a host notice
      // or a retry row naming the sender.
      if (
        tail &&
        tail.state === "waiting" &&
        tail.waitingOn?.kind === "thread-busy" &&
        tail.editable &&
        tail.senderThreadId === senderThreadId &&
        tail.initiator === "agent" &&
        tail.systemNotice == null &&
        tail.payload.kind === "inline"
      ) {
        const earlier = tail.content as UpdateInput;
        const seen = new Set(earlier.map(blockKey));
        // The report-back note repeats on every message from a coordinator; keep one copy.
        const added = (input as UpdateInput).filter((block) => !(block.type === "text" && block.visibility === "agent-only" && seen.has(blockKey(block))));
        merge = { rowId: tail.id, content: [...earlier, MERGED_NOTE, MERGED_SEPARATOR, ...added] };
        await bb.sdk.threads.queuedMessages.update({ threadId, queuedMessageId: tail.id, expectedUpdatedAt: tail.updatedAt, input: merge.content });
        return;
      }
    } catch (error) {
      // A failed queue read tried no merge: the send below meets the same host and reports its error.
      if (merge) {
        // An update can fail after the host applied it (a lost response): look before queuing a second copy.
        if (await holdsMerge(bb, threadId, merge)) return;
        bb.log.warn(`Could not merge into the queued message of ${threadId}; queuing it on its own: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  await bb.sdk.threads.send({ threadId, input, mode: "queue-if-active", senderThreadId });
}

// Compared on what the reader sees, not on how the host serializes a stored block.
function blockKey(block: UpdateInput[number]): string {
  return JSON.stringify([block.type, "text" in block ? block.text : null, block.visibility ?? null]);
}

// Whether the queued row already holds the merged content. A failed read counts as no: a duplicate beats a lost message.
async function holdsMerge(bb: BbPluginApi, threadId: string, merge: { rowId: string; content: UpdateInput }): Promise<boolean> {
  try {
    const row = (await bb.sdk.threads.queuedMessages.list({ threadId })).find((queued) => queued.id === merge.rowId);
    const stored = (row?.content ?? []) as UpdateInput;
    return stored.length === merge.content.length && stored.every((block, i) => blockKey(block) === blockKey(merge.content[i]!));
  } catch {
    return false;
  }
}

export async function sendBotMessage(
  bb: BbPluginApi,
  store: BotStore,
  params: {
    senderThreadId?: string;
    target: string;
    message: string;
    threadId?: string;
    newThread?: boolean;
  },
  publish: () => void,
): Promise<{ botId: string; botName: string; threadId: string; spawned: boolean }> {
  const body = params.message.trim();
  if (!body) throw new Error("Message must not be empty.");
  if (body.length > 16000) throw new Error("Message is too long (max 16,000 characters).");

  const resolvedTarget = await findBotTarget(bb, store, params.target);
  const senderBot = params.senderThreadId
    ? (await resolveThreadBot(bb, store, params.senderThreadId, publish))?.bot ?? null
    : null;
  const sender = params.senderThreadId ? { threadId: params.senderThreadId, bot: senderBot } : null;
  const framed = frameBotMessage(sender, body);

  // Materialize project bot if needed before messaging it
  const targetBot =
    resolvedTarget.kind === "project" ? store.ensureProjectBot(resolvedTarget.project).bot : resolvedTarget.bot;
  const coordinator = assignmentFrom(params.senderThreadId, senderBot, targetBot.kind);
  const input = [{ type: "text" as const, text: framed, mentions: [] }, ...(coordinator ? [reportBackInput(coordinator)] : [])];
  const delivered = (threadId: string, spawned: boolean) => {
    if (coordinator) store.noteAssignment(threadId, coordinator.threadId);
    publish();
    return { botId: targetBot.id, botName: targetBot.name, threadId, spawned };
  };

  // 1. Explicit target thread
  if (params.threadId) {
    const existing = await bb.sdk.threads.get({ threadId: params.threadId });
    if (existing.archivedAt !== null || existing.deletedAt !== null) {
      throw new Error("Target thread is archived or deleted.");
    }
    const owner = await resolveThreadBot(bb, store, params.threadId, publish);
    if (!owner || owner.bot.id !== targetBot.id) {
      throw new Error(`Thread ${params.threadId} does not belong to bot ${targetBot.name} (${targetBot.id}).`);
    }
    await sendFromThread(bb, { threadId: params.threadId, input, senderThreadId: params.senderThreadId });
    return delivered(params.threadId, false);
  }

  // 2. Find an existing thread unless newThread was requested
  if (!params.newThread) {
    const specialThreadIds = new Set(store.allSpecialThreads().map((s) => s.threadId));
    const threadId = routingThread(store, targetBot.id, await listBotThreads(bb, store, resolvedTarget, publish), specialThreadIds);
    if (threadId) {
      await sendFromThread(bb, { threadId, input, senderThreadId: params.senderThreadId });
      return delivered(threadId, false);
    }
  }

  // 3. Auto-spawn a thread for the target bot so coordination works even on first contact
  store.assertStateReadable();
  if (resolvedTarget.kind === "project") {
    const spawned = await bb.sdk.threads.spawn({
      projectId: resolvedTarget.project.id,
      environment: { type: "project-default" },
      input,
    });
    store.rememberViewed(targetBot.id, spawned.id);
    return delivered(spawned.id, true);
  }

  const personalProjectId = await getPersonalProjectId(bb);
  const token = randomUUID();
  store.stageStart(token, { botId: targetBot.id, kind: "unaffiliated", projectId: personalProjectId });
  const spawned = await bb.sdk.threads.spawn({
    projectId: personalProjectId,
    environment: { type: "host", workspace: { type: "personal" } },
    input: [
      { type: "text", text: framed, mentions: [] },
      {
        type: "text",
        text: `[bb-project-bot-start:${token}]\nThis conversation belongs to unaffiliated bot ${targetBot.name} (${targetBot.id}).`,
        mentions: [],
        visibility: "agent-only",
      },
    ],
  });
  // Its first dispatch may have bound it already
  if (!store.takeStart(token, spawned.id)) store.bindThread(spawned.id, targetBot.id);
  store.rememberViewed(targetBot.id, spawned.id);
  return delivered(spawned.id, true);
}
