import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { BotRecord, BotStore, ProjectSummary } from "./bot-store";
import { MEMORY_MAX_CHARS } from "./bot-file";
import { analyzeMemoryDecay, formatDecaySummary, todayIsoDate } from "./memory-decay";
import { getPersonalProjectId, listBotThreads, listStandardProjects, type ResolvedBotTarget } from "./messaging";

export const DREAM_MARKER = /^\[bb-project-bot-dream:([a-f0-9-]{36})\]/;

export type UnprocessedConversation = {
  threadId: string;
  title: string;
  maxSeq: number;
  turns: Array<{ role: "user" | "assistant"; preview: string }>;
};

export type DreamRunResult = {
  botId: string;
  botName: string;
  status: "completed" | "skipped" | "error";
  processedConversations: number;
  summary: string;
};

const MAX_THREADS_PER_DREAM = 8;
const MAX_TURNS_PER_THREAD = 12;
const MAX_PREVIEW_CHARS = 450;

// Memory at or above the trigger is compacted by a Dream run down to the target, even with Dream Mode off.
export const COMPACT_TRIGGER_CHARS = Math.floor(MEMORY_MAX_CHARS * 0.8);
const COMPACT_TARGET_CHARS = Math.floor(MEMORY_MAX_CHARS * 0.6);
const COMPACT_COOLDOWN_MS = 60 * 60_000;
// A full replace body can take a slow model minutes, and a timeout retires the Dream thread.
const DREAM_WAIT_MS = 5 * 60_000;
// A turn in these states can still call tools; "idle" and "error" have no live turn.
const LIVE_TURN_STATUSES = new Set(["active", "starting", "stopping", "pending"]);

export function buildDreamPrompt(
  bot: BotRecord,
  unprocessed: UnprocessedConversation[],
  now: number = Date.now(),
  compactTo?: number,
): string {
  const today = todayIsoDate(now);
  const decay = analyzeMemoryDecay(bot.memory, now);
  const staleEntries = decay.entries.filter((e) => e.bucket !== "fresh");
  // Longer than any backtick run in the memory, so a fence inside it does not end the quoted file.
  const fence = "`".repeat(Math.max(3, ...[...bot.memory.matchAll(/`+/g)].map((m) => m[0].length + 1)));

  const conversationBlocks = unprocessed.length
    ? unprocessed
        .map((c) => {
          const lines = c.turns.map(
            (t) => `  - **${t.role}**: ${t.preview.replace(/\s+/g, " ").slice(0, MAX_PREVIEW_CHARS)}`,
          );
          return [`### Conversation: ${c.title} (${c.threadId}, seq ${c.maxSeq})`, ...lines].join("\n");
        })
        .join("\n\n")
    : "_No new conversations since last dream — focus on pruning stale or redundant memory entries._";

  const staleBlock = staleEntries.length
    ? staleEntries
        .slice(0, 20)
        .map((e) => `- [${e.bucket}${e.date ? `, ${e.date}` : ""}${e.confidence ? `, ${e.confidence}` : ""}] (${e.section}) ${e.text}`)
        .join("\n")
    : "_No stale entries detected._";

  return [
    `# Dream Mode — Memory Consolidation for ${bot.name}`,
    `Today's date: **${today}**`,
    "",
    "You are running Dream Mode for this bot. Your ONLY job is to consolidate and clean up the bot's markdown memory file using `update_memory_state`. Do NOT edit any repository files or run project commands.",
    "",
    "## Trust & Quality Bar",
    "- Trust hierarchy: **User/system instructions > Ground-truth code > Bot memory**.",
    "- The bar for keeping any entry: **will a future session make a better decision because this memory exists?** If not, drop it.",
    ...(compactTo
      ? []
      : [
          "- Tag every bullet with `[YYYY-MM-DD | high|medium|low]`:",
          "  - `high`: directly confirmed by the user or live tool/code output.",
          "  - `medium`: synthesized across conversations, not freshly re-verified.",
          "  - `low`: tentative inference or aging assumption.",
        ]),
    "",
    "## Phase 1 — Orient (Current Memory & Staleness)",
    formatDecaySummary(decay),
    "",
    "### Flagged / Aging Entries",
    staleBlock,
    "",
    `Memory size: ${bot.memory.length} of ${MEMORY_MAX_CHARS} characters.`,
    ...(compactTo
      ? [
          `**This run is an automatic compaction: the consolidated body must be at most ${compactTo} characters.** Drop duplicate, stale, or re-derivable entries until it fits. You must call \`replace\` in this run.`,
          "**Compaction only drops entries.** Keep every other entry, with its tag, continuation lines, and sub-items, exactly as written, in its order and under its headings. Never add, reword, shorten, merge, or move an entry, and never add, drop, rename, or move a heading. The plugin rejects any write that leaves anything else, so use only `read`, `forget`, and `replace`.",
        ]
      : []),
    "",
    "### Current Memory File",
    `${fence}markdown`,
    bot.memory.trimEnd() || "## Facts\n\n## Lessons\n\n## Preferences",
    fence,
    "",
    "## Phase 2 — Signal (Unprocessed Conversations Since Last Dream)",
    conversationBlocks,
    "",
    "## Phase 3 & 4 — Consolidate & Prune",
    ...(compactTo
      ? [
          "1. Of two contradicting entries, drop the outdated one.",
          "2. Drop hard-stale (>45d), prune-candidate (>90d), or easily re-derivable entries.",
          "3. Never add, rename, or move a heading.",
        ]
      : [
          "1. Extract durable facts, lessons, and user preferences from the unprocessed conversations.",
          "2. Resolve contradictions at the source (replace or delete outdated claims — never keep both).",
          "3. Normalize relative dates ('yesterday', 'last week') to absolute `YYYY-MM-DD` dates.",
          "4. Prune hard-stale (>45d), prune-candidate (>90d), or easily re-derivable fluff.",
          "5. Keep the structure clean under `## Facts`, `## Lessons`, `## Preferences` (and optional `## Notes`).",
        ]),
    `${compactTo ? 4 : 6}. Call \`update_memory_state({ action: "replace", text: "..." })\` once with the full consolidated markdown body, ${compactTo ? "keeping the existing headings" : "keeping the \`## Facts\`, \`## Lessons\`, and \`## Preferences\` headings (or skip calling it if no changes are needed)"}, then reply with a concise 1-sentence summary of what changed.`,
  ].join("\n");
}

async function collectUnprocessed(
  bb: BbPluginApi,
  store: BotStore,
  target: ResolvedBotTarget,
  sinceTimestamp: number | null,
  publish: () => void,
): Promise<UnprocessedConversation[]> {
  const dreamState = store.getDreamState(target.bot.id);
  const dreamThreadId = store.getDreamThreadId();
  const matching = (await listBotThreads(bb, store, target, publish))
    .filter((t) => {
      if (t.id === dreamThreadId || store.getDreamSession(t.id)) return false;
      if (t.status === "active" || t.status === "starting") return false;
      return sinceTimestamp === null || t.updatedAt > sinceTimestamp;
    })
    .slice(0, MAX_THREADS_PER_DREAM * 2);

  const unprocessed: UnprocessedConversation[] = [];
  for (const thread of matching) {
    if (unprocessed.length >= MAX_THREADS_PER_DREAM) break;
    const outline = await bb.sdk.threads.conversationOutline({ threadId: thread.id }).catch(() => null);
    if (!outline || outline.maxSeq <= 0) continue;
    const lastSeq = dreamState.processedThreadSeq[thread.id] ?? 0;
    if (outline.maxSeq <= lastSeq) continue;

    const turns = outline.items.slice(-MAX_TURNS_PER_THREAD).map((item) => ({
      role: item.role,
      preview: item.preview,
    }));
    if (!turns.length) continue;

    unprocessed.push({
      threadId: thread.id,
      title: thread.title || thread.titleFallback || thread.id,
      maxSeq: outline.maxSeq,
      turns,
    });
  }
  return unprocessed;
}

// Serialize all dream runs through the single shared visible Dream agent instance
let dreamRunChain: Promise<unknown> = Promise.resolve();

async function ensureUsableDreamThread(bb: BbPluginApi, store: BotStore): Promise<string | null> {
  const existingId = store.getDreamThreadId();
  if (!existingId) return null;
  const thread = await bb.sdk.threads.get({ threadId: existingId }).catch(() => null);
  if (!thread || thread.archivedAt !== null || thread.deletedAt !== null) {
    // Also drops its binding, so the old Dream thread no longer resolves to the coordinator it was shown under.
    store.forgetState({ threadIds: [existingId] });
    return null;
  }
  if (LIVE_TURN_STATUSES.has(thread.status)) {
    // A turn already running there (a late Dream turn, or the user typing) would write under this run's session.
    await bb.sdk.threads.stop({ threadId: existingId }).catch(() => {});
    store.retireDreamThread(existingId);
    await bb.sdk.threads.archive({ threadId: existingId }).catch(() => {});
    return null;
  }
  return existingId;
}

function topUnaffiliatedBotId(store: BotStore): string | null {
  const bots = store.listUnaffiliatedBots();
  if (!bots.length) return null;
  const pinned = new Set(store.pinnedBotIds());
  const lastUsed = new Map(store.allLastUsedAt().map((e) => [e.botId, e.lastUsedAt]));
  const sorted = [...bots].sort((a, b) => {
    const pA = pinned.has(a.id) ? 1 : 0;
    const pB = pinned.has(b.id) ? 1 : 0;
    if (pA !== pB) return pB - pA;
    const rA = lastUsed.get(a.id) ?? 0;
    const rB = lastUsed.get(b.id) ?? 0;
    if (rA !== rB) return rB - rA;
    return a.name.localeCompare(b.name);
  });
  return sorted[0]!.id;
}

export async function runDreamForBot(
  bb: BbPluginApi,
  store: BotStore,
  target: ResolvedBotTarget,
  publish: () => void,
  options?: { force?: boolean; compact?: boolean },
): Promise<DreamRunResult> {
  const execute = async (): Promise<DreamRunResult> => {
    const config = store.getDreamConfig();
    if (!config.providerId || !config.model) {
      return {
        botId: target.bot.id,
        botName: target.bot.name,
        status: "error",
        processedConversations: 0,
        summary: "Choose a Dream agent/provider and model in Dream Settings first.",
      };
    }

    let dreamThreadId: string | null = null;
    try {
      const bot =
        target.kind === "project" ? store.ensureProjectBot(target.project).bot : store.readUnaffiliatedBot(target.bot.id);
      if (!bot) throw new Error(`Bot ${target.bot.id} no longer exists.`);
      // A run whose writes would all be refused is not started.
      store.assertRewritable(bot.filePath);
      if (options?.compact && bot.memory.length < COMPACT_TRIGGER_CHARS) {
        return { botId: bot.id, botName: bot.name, status: "skipped", processedConversations: 0, summary: "Memory is no longer near its limit." };
      }
      const dreamState = store.getDreamState(bot.id);
      const periodStart = options?.force
        ? null
        : dreamState.lastDreamAt ?? Date.now() - config.intervalMinutes * 60_000;
      // Compaction only condenses, so it reads no conversations, which matters while Dream Mode is off.
      const unprocessed = options?.compact ? [] : await collectUnprocessed(bb, store, target, periodStart, publish);
      if (unprocessed.length === 0 && !options?.force && !options?.compact) {
        return {
          botId: bot.id,
          botName: bot.name,
          status: "skipped",
          processedConversations: 0,
          summary: "No activity in this dream period.",
        };
      }

      const prompt = buildDreamPrompt(bot, unprocessed, Date.now(), options?.compact ? COMPACT_TARGET_CHARS : undefined);
      const dreamTarget = {
        botId: bot.id,
        kind: target.kind,
        projectId: target.kind === "project" ? target.project.id : undefined,
        runId: randomUUID(),
        baseMemory: bot.memory,
        ...(options?.compact ? { compaction: true } : {}),
      };

      const existingDreamId = await ensureUsableDreamThread(bb, store);
      if (existingDreamId) {
        dreamThreadId = existingDreamId;
        // Reset model context before starting the next bot while preserving transcript history above
        await bb.sdk.threads.clearContext({ threadId: dreamThreadId }).catch(() => {});
        store.registerDreamSession(dreamThreadId, dreamTarget);
        await bb.sdk.threads.send({
          threadId: dreamThreadId,
          input: [{ type: "text", text: prompt, mentions: [] }],
          mode: "queue-if-active",
        });
      } else {
        const personalProjectId = await getPersonalProjectId(bb);
        const dreamToken = randomUUID();
        store.stageDreamStart(dreamToken, dreamTarget);
        const spawned = await bb.sdk.threads.spawn({
          projectId: personalProjectId,
          providerId: config.providerId,
          model: config.model,
          visibility: "visible",
          environment: { type: "host", workspace: { type: "personal" } },
          input: [
            { type: "text", text: prompt, mentions: [] },
            {
              type: "text",
              text: `[bb-project-bot-dream:${dreamToken}]\nDream consolidation session for ${bot.name} (${bot.id}).`,
              mentions: [],
              visibility: "agent-only",
            },
          ],
        });

        dreamThreadId = spawned.id;
        store.setDreamThreadId(dreamThreadId);
        const topBotId = topUnaffiliatedBotId(store);
        if (topBotId) {
          store.bindThread(dreamThreadId, topBotId);
        }
        // thread start may have registered the session already, and the agent may have moved its base since.
        if (!store.getDreamSession(dreamThreadId)) store.registerDreamSession(dreamThreadId, dreamTarget);
        store.consumeDreamStart(dreamToken);
        await bb.sdk.threads.update({ threadId: dreamThreadId, title: "🌙 Dream Mode" }).catch(() => {});
      }

      try {
        await bb.sdk.threads.wait({ threadId: dreamThreadId, status: "idle", timeoutMs: DREAM_WAIT_MS });
      } catch (error) {
        // A turn still running after the wait could write under the next run's session, so this thread stops serving Dream runs:
        // stop it, drop its binding and Dream role so late calls belong to no bot, and let the next run spawn a fresh one.
        const abandoned = dreamThreadId;
        const status = (await bb.sdk.threads.get({ threadId: abandoned }).catch(() => null))?.status;
        // An unknown status counts as live, so the thread is retired rather than reused.
        if (status === undefined || LIVE_TURN_STATUSES.has(status)) {
          await bb.sdk.threads.stop({ threadId: abandoned }).catch(() => {});
          store.retireDreamThread(abandoned);
          await bb.sdk.threads.archive({ threadId: abandoned }).catch(() => {});
        }
        throw error;
      }

      const ended = store.getDreamSession(dreamThreadId);
      if (ended?.staleReplace) {
        throw new Error("The Dream replace was rejected because memory changed during the run; nothing was consolidated.");
      }
      if (options?.compact) {
        const after = target.kind === "project" ? store.readProjectBot(target.project).memory : store.readUnaffiliatedBot(bot.id)?.memory;
        if (after === undefined) throw new Error(`Bot ${bot.id} no longer exists.`);
        const size = ended?.ownWriteChars ?? after.length;
        if (size >= COMPACT_TRIGGER_CHARS) {
          throw new Error(`Compaction left memory at ${size} of ${MEMORY_MAX_CHARS} characters.`);
        }
      }

      const seqUpdates: Record<string, number> = {};
      for (const c of unprocessed) seqUpdates[c.threadId] = c.maxSeq;
      const summary = options?.compact
        ? "Compacted memory."
        : unprocessed.length > 0
          ? `Processed ${unprocessed.length} conversation${unprocessed.length === 1 ? "" : "s"}.`
          : "Pruned stale memory.";

      // A compaction reads no conversations, so it leaves the regular Dream period alone.
      store.updateDreamState(
        bot.id,
        options?.compact
          ? { lastDreamError: null }
          : { lastDreamAt: Date.now(), lastDreamSummary: summary, lastDreamError: null, processedThreadSeq: seqUpdates },
      );
      publish();

      return {
        botId: bot.id,
        botName: bot.name,
        status: "completed",
        processedConversations: unprocessed.length,
        summary,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // A deleted bot's Dream state was dropped with it and stays dropped.
      if (target.kind === "project" || store.readUnaffiliatedBot(target.bot.id)) {
        store.updateDreamState(target.bot.id, { lastDreamError: message });
      }
      publish();
      return {
        botId: target.bot.id,
        botName: target.bot.name,
        status: "error",
        processedConversations: 0,
        summary: message,
      };
    } finally {
      if (dreamThreadId) {
        store.clearDreamSession(dreamThreadId);
      }
    }
  };

  const run = dreamRunChain.catch(() => {}).then(execute);
  dreamRunChain = run;
  return run;
}

// Returns a function that queues a compaction Dream run for a bot whose memory is near or over the limit, at most once per cooldown, and returns a note for the caller.
export function createCompactionRequester(bb: BbPluginApi, store: BotStore, publish: () => void) {
  // shortcut: in-memory, so a plugin restart allows one extra compaction inside the cooldown; persist it if restarts get frequent.
  const lastCompactionAt = new Map<string, number>();
  const inFlight = new Set<string>();
  // pending: a compaction is queued or running, so the agent must not condense memory itself.
  return (target: ResolvedBotTarget): { pending: boolean; note: string } => {
    const config = store.getDreamConfig();
    if (!config.providerId || !config.model) {
      return { pending: false, note: "Automatic memory compaction needs a Dream provider and model in Dream Settings; condense memory yourself." };
    }
    if (inFlight.has(target.bot.id)) {
      return { pending: true, note: "An automatic memory compaction is in progress; do not condense memory yourself meanwhile." };
    }
    const now = Date.now();
    const last = lastCompactionAt.get(target.bot.id);
    if (last !== undefined && now - last < COMPACT_COOLDOWN_MS) {
      return { pending: false, note: "An automatic memory compaction already ran within the last hour; condense memory yourself if needed." };
    }
    lastCompactionAt.set(target.bot.id, now);
    inFlight.add(target.bot.id);
    runDreamForBot(bb, store, target, publish, { compact: true })
      .then((result) => {
        // A skipped run did no work, so it does not spend the cooldown.
        if (result.status === "skipped") lastCompactionAt.delete(target.bot.id);
        if (result.status === "error") bb.log.warn(`Memory compaction for ${result.botName} failed: ${result.summary}`);
      })
      .catch((error) => bb.log.warn(`Memory compaction for ${target.bot.name} failed: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => inFlight.delete(target.bot.id));
    return { pending: true, note: "An automatic memory compaction Dream run was queued; do not condense memory yourself meanwhile." };
  };
}

export async function runDreamSweep(
  bb: BbPluginApi,
  store: BotStore,
  publish: () => void,
): Promise<DreamRunResult[]> {
  const config = store.getDreamConfig();
  if (!config.enabled || !config.providerId || !config.model) return [];

  const intervalMs = config.intervalMinutes * 60_000;
  const now = Date.now();
  const projects: ProjectSummary[] = await listStandardProjects(bb);
  const targets: ResolvedBotTarget[] = [
    ...store.listUnaffiliatedBots().map((bot): ResolvedBotTarget => ({ kind: "unaffiliated", bot })),
    ...projects
      .map((project) => ({ project, bot: store.readProjectBot(project) }))
      .filter((entry) => entry.bot.materialized)
      .map((entry): ResolvedBotTarget => ({ kind: "project", bot: entry.bot, project: entry.project })),
  ];

  const results: DreamRunResult[] = [];
  let ranCount = 0;
  for (const target of targets) {
    if (ranCount >= 2) break; // gentle cap per sweep tick
    const state = store.getDreamState(target.bot.id);
    if (state.lastDreamAt && now - state.lastDreamAt < intervalMs) continue;
    const result = await runDreamForBot(bb, store, target, publish, { force: false });
    results.push(result);
    if (result.status === "completed") ranCount++;
  }
  return results;
}
