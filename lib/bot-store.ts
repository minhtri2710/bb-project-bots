import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { BotAvatar } from "./appearance";
import { dreamConfigSchema, id as stateId, specialThreadSchema, type DreamConfigDto, type SpecialThreadDto, type SpecialThreadIconId } from "../contract";
import {
  applyMemoryOperation,
  DEFAULT_MEMORY_TEMPLATE,
  defaultProjectSoul,
  defaultUnaffiliatedSoul,
  deterministicAvatar,
  isValidColor,
  isValidExpression,
  isValidMotion,
  isValidShape,
  parseBotMarkdown,
  projectBotHash,
  projectBotIdForPath,
  serializeBotMarkdown,
  type BotFrontmatter,
  type BotKind,
  type MemoryOperation,
} from "./bot-file";

export type ProjectSummary = {
  id: string;
  kind: "standard" | "personal";
  name: string;
  sources?: Array<{ id: string; hostId: string; path: string; isDefault: boolean }>;
};

export type BotRecord = {
  id: string;
  kind: BotKind;
  name: string;
  role: string;
  avatar: BotAvatar;
  soul: string;
  memory: string;
  filePath: string;
  directoryPath?: string;
  projectId?: string;
  projectPath?: string;
  projectHostId?: string;
  fileHash?: string;
  materialized: boolean;
  createdAt: number;
  updatedAt: number;
};

export type SpecialThreadRecord = SpecialThreadDto;

export const DEFAULT_DREAM_CONFIG: DreamConfigDto = {
  enabled: false,
  providerId: "",
  model: "",
  intervalMinutes: 60,
};

export type DreamSessionTarget = {
  botId: string;
  kind: BotKind;
  projectId?: string;
  // One Dream run; a call that resolved its session before the lock and finds another run's session inside it is rejected.
  runId: string;
  // The memory the Dream agent last saw; its replace is rejected if memory has changed since.
  baseMemory: string;
  // Set while the agent's last replace was rejected as stale, so the run does not count as consolidated.
  staleReplace?: boolean;
  // Size of memory after the agent's own last write; later bot writes do not count against the run.
  ownWriteChars?: number;
  // An automatic compaction, which may only condense the memory it was given.
  compaction?: boolean;
  // The last memory of a compaction that is recoverable: backed up, or written by the agent from such.
  recoverable?: string;
};

type PendingStart = {
  botId: string;
  kind: BotKind;
  projectId: string;
  createdAt: number;
};

function atomicWrite(filePath: string, content: string | Buffer): void {
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  writeFileSync(tmp, content, "utf8");
  try {
    renameSync(tmp, filePath);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore cleanup errors
    }
    throw error;
  }
}

const botDreamStateSchema = z.strictObject({
  lastDreamAt: z.number().nullable(),
  lastDreamSummary: z.string().nullable(),
  lastDreamError: z.string().nullable(),
  processedThreadSeq: z.record(stateId, z.number()),
});
export type BotDreamState = z.infer<typeof botDreamStateSchema>;
// The one shape of the state file. A field may be missing (it starts empty), but one that is present
// must match, and an unknown one is refused: a state file is read whole or not at all, never partly and then saved.
const runtimeStateSchema = z.strictObject({
  threadBindings: z.record(stateId, stateId).default({}),
  lastViewed: z.record(stateId, stateId).default({}),
  // Per bot: the last regular (non-Special) thread opened in the sidebar or started by this plugin; message({ to: botId }) routes here.
  routingThreads: z.record(stateId, stateId).default({}),
  lastUsedAt: z.record(stateId, z.number()).default({}),
  pinnedBotIds: z.array(stateId).default([]),
  settledBotIds: z.array(stateId).default([]),
  settledThreads: z.record(stateId, z.number()).default({}),
  threadOrder: z
    .record(stateId, z.array(stateId).refine((ids) => new Set(ids).size === ids.length, "a thread is listed twice"))
    .default({}),
  specialThreads: z
    .record(stateId, specialThreadSchema)
    .refine((specials) => Object.entries(specials).every(([threadId, special]) => special.threadId === threadId), "a Special thread is filed under another thread's ID")
    .default({}),
  dreamConfig: dreamConfigSchema.default({ ...DEFAULT_DREAM_CONFIG }),
  dreamThreadId: stateId.nullable().default(null),
  dreamState: z.record(stateId, botDreamStateSchema).default({}),
  // Per thread: the coordinator thread whose bot message last assigned it work; turns there report back to it.
  assignedBy: z.record(stateId, stateId).default({}),
  // Per thread in error: when its failure was reported. Cleared once it completes a turn, so a retry that fails again is not reported twice.
  failureNotices: z.record(stateId, z.number()).default({}),
});
type RuntimeState = z.infer<typeof runtimeStateSchema>;

export class UnreadableStateError extends Error {}

export function resolveProjectPath(project: ProjectSummary): string {
  const defaultSource = project.sources?.find((source) => source.isDefault) ?? project.sources?.[0];
  return defaultSource?.path?.trim() || project.id;
}

export function resolveProjectHostId(project: ProjectSummary): string | undefined {
  const defaultSource = project.sources?.find((source) => source.isDefault) ?? project.sources?.[0];
  return defaultSource?.hostId || undefined;
}

export function defaultRootDir(): string {
  return process.env.BB_PROJECT_BOTS_DIR?.trim() || join(homedir(), ".bb", "project-bots");
}

const SAFE_BOT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

function assertSafeBotId(botId: string): void {
  if (!SAFE_BOT_ID.test(botId)) {
    throw new Error(`Invalid bot ID: ${botId}`);
  }
}

function buildAvatar(fm: Partial<BotFrontmatter>, fallback: BotAvatar): BotAvatar {
  return {
    color: isValidColor(fm.color) ? fm.color : fallback.color,
    shape: isValidShape(fm.shape) ? fm.shape : fallback.shape,
    expression: isValidExpression(fm.expression) ? fm.expression : fallback.expression,
    motion: isValidMotion(fm.motion) ? fm.motion : fallback.motion,
  };
}

export function createBotStore(rootDir: string = defaultRootDir()) {
  const unaffiliatedRoot = join(rootDir, "unaffiliated");
  const statePath = join(rootDir, ".state.json");
  const pendingStarts = new Map<string, PendingStart>();
  const pendingDreams = new Map<string, DreamSessionTarget & { createdAt: number }>();
  const dreamSessions = new Map<string, DreamSessionTarget>();
  // Dream threads whose turn outlived its run; they stay Dream threads with no session, so their calls are refused.
  // shortcut: in-memory, which is enough because a restart ends the turns it guards against.
  const retiredDreamThreads = new Set<string>();
  // threadId is set once a thread was created for it but could not take it yet: only that thread may.
  let stagedCompose: { botId: string; projectId: string; expiresAt: number; threadId?: string } | null = null;

  function ensureDirs(): void {
    mkdirSync(rootDir, { recursive: true });
    mkdirSync(unaffiliatedRoot, { recursive: true });
  }

  function loadState(): RuntimeState {
    if (!existsSync(statePath)) return runtimeStateSchema.parse({});
    let raw: Buffer;
    try {
      raw = readFileSync(statePath);
    } catch (error) {
      unreadableState(null, error instanceof Error ? error.message : String(error));
    }
    let json: unknown;
    try {
      // Fatal: a byte that is not UTF-8 would otherwise be read as U+FFFD and saved over the original.
      // The decoder drops a BOM.
      json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
    } catch (error) {
      unreadableState(raw, error instanceof Error ? error.message : String(error));
    }
    const result = runtimeStateSchema.safeParse(json);
    if (!result.success) {
      const issue = result.error.issues[0]!;
      unreadableState(raw, `${issue.path.join(".") || "the file"}: ${issue.message}`);
    }
    return result.data;
  }

  // A state file that does not read is never reset or written over: everything that reads state fails
  // until it is fixed or removed, and a copy is kept in case it is removed.
  function unreadableState(raw: Buffer | null, reason: string): never {
    let kept = "it could not be opened to keep a copy";
    if (raw !== null) {
      const copy = join(rootDir, `.state.json.unreadable-${createHash("sha256").update(raw).digest("hex").slice(0, 12)}`);
      kept = `a copy is at ${copy}`;
      try {
        if (!existsSync(copy)) atomicWrite(copy, raw);
      } catch (error) {
        kept = `no copy could be kept (${error instanceof Error ? error.message : String(error)})`;
      }
    }
    throw new UnreadableStateError(`Project Bots state ${statePath} cannot be read (${reason}); ${kept}. Nothing is saved until the file is fixed or removed.`);
  }

  function saveState(state: RuntimeState): void {
    // What is saved must read back: a write the schema rejects fails here, not on every later read.
    const checked = runtimeStateSchema.parse(state);
    ensureDirs();
    atomicWrite(statePath, `${JSON.stringify(checked, null, 2)}\n`);
  }

  function projectBotFilePath(projectPath: string): { fileHash: string; filePath: string } {
    const fileHash = projectBotHash(projectPath);
    return { fileHash, filePath: join(rootDir, `${fileHash}.md`) };
  }

  function buildProjectFrontmatter(project: ProjectSummary, projectPath: string, now: number): BotFrontmatter {
    const avatar = deterministicAvatar(projectPath);
    return {
      id: projectBotIdForPath(projectPath),
      kind: "project",
      projectId: project.id,
      projectPath,
      name: project.name,
      role: "Project Bot",
      color: avatar.color,
      shape: avatar.shape,
      expression: avatar.expression,
      motion: avatar.motion,
      soul: defaultProjectSoul(project.name),
      createdAt: now,
      updatedAt: now,
    };
  }

  function readProjectBot(project: ProjectSummary): BotRecord {
    const projectPath = resolveProjectPath(project);
    const projectHostId = resolveProjectHostId(project);
    const { fileHash, filePath } = projectBotFilePath(projectPath);
    const fallbackAvatar = deterministicAvatar(projectPath);
    const defaultId = projectBotIdForPath(projectPath);

    if (!existsSync(filePath)) {
      return {
        id: defaultId,
        kind: "project",
        name: project.name,
        role: "Project Bot",
        avatar: fallbackAvatar,
        soul: defaultProjectSoul(project.name),
        memory: DEFAULT_MEMORY_TEMPLATE,
        filePath,
        projectId: project.id,
        projectPath,
        ...(projectHostId ? { projectHostId } : {}),
        fileHash,
        materialized: false,
        createdAt: 0,
        updatedAt: 0,
      };
    }

    const parsed = parseBotMarkdown(readFileSync(filePath, "utf8"));
    const fm = parsed.frontmatter;
    return {
      id: stateId.safeParse(fm.id).success ? (fm.id as string) : defaultId,
      kind: "project",
      name: typeof fm.name === "string" && fm.name.trim() ? fm.name.trim() : project.name,
      role: typeof fm.role === "string" ? fm.role : "Project Bot",
      avatar: buildAvatar(fm, fallbackAvatar),
      soul: typeof fm.soul === "string" ? fm.soul : defaultProjectSoul(project.name),
      memory: parsed.body || DEFAULT_MEMORY_TEMPLATE,
      filePath,
      projectId: project.id,
      projectPath,
      ...(projectHostId ? { projectHostId } : {}),
      fileHash,
      materialized: true,
      createdAt: typeof fm.createdAt === "number" ? fm.createdAt : 0,
      updatedAt: typeof fm.updatedAt === "number" ? fm.updatedAt : 0,
    };
  }

  function ensureProjectBot(project: ProjectSummary): { bot: BotRecord; created: boolean } {
    ensureDirs();
    const projectPath = resolveProjectPath(project);
    const { filePath } = projectBotFilePath(projectPath);
    if (existsSync(filePath)) {
      return { bot: readProjectBot(project), created: false };
    }
    const now = Date.now();
    const fm = buildProjectFrontmatter(project, projectPath, now);
    atomicWrite(filePath, serializeBotMarkdown(fm, DEFAULT_MEMORY_TEMPLATE));
    return { bot: readProjectBot(project), created: true };
  }

  // Rewriting a file whose frontmatter did not parse would drop what was left unread (a multi-line soul,
  // or frontmatter read as memory), so the write is refused until the file is fixed by hand.
  function assertRewritable(filePath: string): void {
    const error = parseBotMarkdown(readFileSync(filePath, "utf8")).frontmatterError;
    if (error) throw new Error(`Not saved: bot file ${filePath} has frontmatter this plugin cannot read (${error}). Fix the file by hand, then try again.`);
  }

  function updateProjectBot(
    project: ProjectSummary,
    patch: { name?: string; role?: string; avatar?: BotAvatar; soul?: string; memory?: string },
  ): BotRecord {
    const { bot } = ensureProjectBot(project);
    const now = Math.max(Date.now(), bot.updatedAt + 1);
    const nextFm: BotFrontmatter = {
      id: bot.id,
      kind: "project",
      projectId: project.id,
      projectPath: bot.projectPath,
      name: patch.name !== undefined ? patch.name.trim() || bot.name : bot.name,
      role: patch.role !== undefined ? patch.role.trim() : bot.role,
      color: patch.avatar?.color ?? bot.avatar.color,
      shape: patch.avatar?.shape ?? bot.avatar.shape,
      expression: patch.avatar?.expression ?? bot.avatar.expression,
      motion: patch.avatar?.motion ?? bot.avatar.motion,
      soul: patch.soul !== undefined ? patch.soul : bot.soul,
      createdAt: bot.createdAt || now,
      updatedAt: now,
    };
    const nextBody = patch.memory !== undefined ? patch.memory : bot.memory;
    assertRewritable(bot.filePath);
    atomicWrite(bot.filePath, serializeBotMarkdown(nextFm, nextBody));
    return readProjectBot(project);
  }

  function unaffiliatedDir(botId: string): string {
    assertSafeBotId(botId);
    return join(unaffiliatedRoot, botId);
  }

  function readUnaffiliatedBot(botId: string): BotRecord | null {
    const dir = unaffiliatedDir(botId);
    const botFile = join(dir, "bot.md");
    if (!existsSync(botFile)) return null;
    const parsed = parseBotMarkdown(readFileSync(botFile, "utf8"));
    const fm = parsed.frontmatter;
    const fallbackAvatar = deterministicAvatar(botId);
    const name = typeof fm.name === "string" && fm.name.trim() ? fm.name.trim() : botId;
    const role = typeof fm.role === "string" ? fm.role : "Coordinator";
    return {
      id: stateId.safeParse(fm.id).success ? (fm.id as string) : botId,
      kind: "unaffiliated",
      name,
      role,
      avatar: buildAvatar(fm, fallbackAvatar),
      soul: typeof fm.soul === "string" ? fm.soul : defaultUnaffiliatedSoul(name, role),
      memory: parsed.body || DEFAULT_MEMORY_TEMPLATE,
      filePath: botFile,
      directoryPath: dir,
      materialized: true,
      createdAt: typeof fm.createdAt === "number" ? fm.createdAt : 0,
      updatedAt: typeof fm.updatedAt === "number" ? fm.updatedAt : 0,
    };
  }

  function listUnaffiliatedBots(): BotRecord[] {
    if (!existsSync(unaffiliatedRoot)) return [];
    const entries = readdirSync(unaffiliatedRoot, { withFileTypes: true });
    const bots: BotRecord[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(entry.name)) continue;
      const bot = readUnaffiliatedBot(entry.name);
      if (bot) bots.push(bot);
    }
    return bots.sort((a, b) => a.createdAt - b.createdAt || a.name.localeCompare(b.name));
  }

  function createUnaffiliatedBot(input: {
    name: string;
    role: string;
    avatar: BotAvatar;
    soul?: string;
    memory?: string;
  }): BotRecord {
    ensureDirs();
    const id = `bot_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const dir = unaffiliatedDir(id);
    mkdirSync(dir, { recursive: true });
    const now = Date.now();
    const name = input.name.trim();
    const role = input.role.trim();
    const fm: BotFrontmatter = {
      id,
      kind: "unaffiliated",
      name,
      role,
      color: input.avatar.color,
      shape: input.avatar.shape,
      expression: input.avatar.expression,
      motion: input.avatar.motion,
      soul: input.soul?.trim() ? input.soul : defaultUnaffiliatedSoul(name, role),
      createdAt: now,
      updatedAt: now,
    };
    const memory = input.memory?.trim() ? input.memory : DEFAULT_MEMORY_TEMPLATE;
    atomicWrite(join(dir, "bot.md"), serializeBotMarkdown(fm, memory));
    return readUnaffiliatedBot(id)!;
  }

  function updateUnaffiliatedBot(
    botId: string,
    patch: { name?: string; role?: string; avatar?: BotAvatar; soul?: string; memory?: string },
  ): BotRecord {
    const existing = readUnaffiliatedBot(botId);
    if (!existing) throw new Error(`Unaffiliated bot ${botId} not found.`);
    const now = Math.max(Date.now(), existing.updatedAt + 1);
    const nextFm: BotFrontmatter = {
      id: existing.id,
      kind: "unaffiliated",
      name: patch.name !== undefined ? patch.name.trim() || existing.name : existing.name,
      role: patch.role !== undefined ? patch.role.trim() : existing.role,
      color: patch.avatar?.color ?? existing.avatar.color,
      shape: patch.avatar?.shape ?? existing.avatar.shape,
      expression: patch.avatar?.expression ?? existing.avatar.expression,
      motion: patch.avatar?.motion ?? existing.avatar.motion,
      soul: patch.soul !== undefined ? patch.soul : existing.soul,
      createdAt: existing.createdAt || now,
      updatedAt: now,
    };
    const nextBody = patch.memory !== undefined ? patch.memory : existing.memory;
    assertRewritable(existing.filePath);
    atomicWrite(existing.filePath, serializeBotMarkdown(nextFm, nextBody));
    return readUnaffiliatedBot(botId)!;
  }

  function deleteUnaffiliatedBot(botId: string): void {
    const dir = unaffiliatedDir(botId);
    // When state cannot be read nothing is deleted; when the files cannot be removed the bot keeps its state.
    loadState();
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
    rmSync(join(rootDir, "compaction-backups", botId), { recursive: true, force: true });
    forgetState({ botIds: [botId] });
  }

  // Every thread ID the runtime state names: the ones forgetState drops for deleted threads.
  function referencedThreadIds(): string[] {
    const state = loadState();
    const ids = new Set([
      ...Object.keys(state.threadBindings),
      ...Object.entries(state.assignedBy).flat(),
      ...Object.keys(state.specialThreads),
      ...Object.keys(state.settledThreads),
      ...Object.keys(state.failureNotices),
      ...Object.values(state.lastViewed),
      ...Object.values(state.routingThreads),
      ...Object.values(state.threadOrder).flat(),
      ...Object.values(state.dreamState).flatMap((dream) => Object.keys(dream.processedThreadSeq)),
      ...(state.dreamThreadId ? [state.dreamThreadId] : []),
    ]);
    return [...ids];
  }

  // Drops runtime state of deleted bots and deleted threads in one state write. Bot markdown files are untouched.
  function forgetState(gone: { botIds?: readonly string[]; threadIds?: readonly string[] }): boolean {
    const bots = new Set(gone.botIds ?? []);
    const threads = new Set(gone.threadIds ?? []);
    for (const threadId of threads) dreamSessions.delete(threadId);
    if (bots.size === 0 && threads.size === 0) return false;
    const state = loadState();
    const before = JSON.stringify(state);
    // Runs before the bindings loop, which drops the binding that names a deleted coordinator bot.
    for (const [threadId, coordinator] of Object.entries(state.assignedBy)) {
      const coordinatorBot = state.threadBindings[coordinator];
      if (threads.has(threadId) || threads.has(coordinator) || (coordinatorBot && bots.has(coordinatorBot))) {
        delete state.assignedBy[threadId];
      }
    }
    for (const [threadId, botId] of Object.entries(state.threadBindings)) {
      if (bots.has(botId) || threads.has(threadId)) delete state.threadBindings[threadId];
    }
    for (const [threadId, special] of Object.entries(state.specialThreads)) {
      if (bots.has(special.botId) || threads.has(threadId)) delete state.specialThreads[threadId];
    }
    for (const threadId of threads) {
      delete state.settledThreads[threadId];
      delete state.failureNotices[threadId];
    }
    for (const map of [state.lastViewed, state.routingThreads]) {
      for (const [botId, threadId] of Object.entries(map)) {
        if (bots.has(botId) || threads.has(threadId)) delete map[botId];
      }
    }
    for (const [botId, threadIds] of Object.entries(state.threadOrder)) {
      const kept = bots.has(botId) ? [] : threadIds.filter((id) => !threads.has(id));
      if (kept.length > 0) state.threadOrder[botId] = kept;
      else delete state.threadOrder[botId];
    }
    for (const [botId, dream] of Object.entries(state.dreamState)) {
      if (bots.has(botId)) {
        delete state.dreamState[botId];
        continue;
      }
      for (const threadId of threads) delete dream.processedThreadSeq[threadId];
    }
    for (const botId of bots) delete state.lastUsedAt[botId];
    state.pinnedBotIds = state.pinnedBotIds.filter((id) => !bots.has(id));
    state.settledBotIds = state.settledBotIds.filter((id) => !bots.has(id));
    if (state.dreamThreadId && threads.has(state.dreamThreadId)) state.dreamThreadId = null;
    if (JSON.stringify(state) === before) return false;
    saveState(state);
    return true;
  }

  function updateBotMemory(
    bot: { kind: "project"; project: ProjectSummary } | { kind: "unaffiliated"; botId: string },
    op: MemoryOperation,
  ): { bot: BotRecord; changed: boolean; summary: string } {
    // Checked before the operation, so a write that cannot be saved never reaches the memory limit and its compaction.
    const writes = op.action !== "read";
    if (bot.kind === "project") {
      const current = ensureProjectBot(bot.project).bot;
      if (writes) assertRewritable(current.filePath);
      const result = applyMemoryOperation(current.memory, op);
      if (!result.changed) return { bot: current, changed: false, summary: result.summary };
      const updated = updateProjectBot(bot.project, { memory: result.body });
      return { bot: updated, changed: true, summary: result.summary };
    }
    const current = readUnaffiliatedBot(bot.botId);
    if (!current) throw new Error(`Unaffiliated bot ${bot.botId} not found.`);
    if (writes) assertRewritable(current.filePath);
    const result = applyMemoryOperation(current.memory, op);
    if (!result.changed) return { bot: current, changed: false, summary: result.summary };
    const updated = updateUnaffiliatedBot(bot.botId, { memory: result.body });
    return { bot: updated, changed: true, summary: result.summary };
  }

  // Memory a compaction is about to overwrite, kept so a bad compaction can be undone by hand.
  // shortcut: one file per compaction, never pruned; prune old ones if compactions become frequent.
  function backupMemory(botId: string, memory: string): string {
    assertSafeBotId(botId);
    const dir = join(rootDir, "compaction-backups", botId);
    mkdirSync(dir, { recursive: true });
    const filePath = join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}.md`);
    atomicWrite(filePath, memory);
    return filePath;
  }

  // Compaction backups of a bot whose file is gone (deleted by hand, or a delete whose removal failed):
  // there is no memory left for them to undo. Only directories named like a bot ID are touched.
  function pruneOrphanBackups(): string[] {
    const backupsRoot = join(rootDir, "compaction-backups");
    if (!existsSync(backupsRoot)) return [];
    const pruned: string[] = [];
    for (const entry of readdirSync(backupsRoot, { withFileTypes: true })) {
      const botId = entry.name;
      if (!entry.isDirectory() || !SAFE_BOT_ID.test(botId)) continue;
      const botFile = botId.startsWith("projbot_")
        ? join(rootDir, `${botId.slice("projbot_".length)}.md`)
        : join(unaffiliatedRoot, botId, "bot.md");
      if (existsSync(botFile)) continue;
      rmSync(join(backupsRoot, botId), { recursive: true, force: true });
      pruned.push(botId);
    }
    return pruned;
  }

  function bindThread(threadId: string, unaffiliatedBotId: string): boolean {
    const state = loadState();
    if (state.threadBindings[threadId] === unaffiliatedBotId) return false;
    state.threadBindings[threadId] = unaffiliatedBotId;
    saveState(state);
    return true;
  }

  // Owners inherited through parent/source links, in one write; true when any was stored. A thread bound
  // meanwhile keeps its binding. A stored inherited owner then counts like an explicit binding, so a later
  // change up the links does not move the thread.
  function inheritBindings(bindings: ReadonlyArray<{ threadId: string; botId: string }>): boolean {
    const state = loadState();
    const unbound = bindings.filter(({ threadId }) => state.threadBindings[threadId] === undefined);
    if (unbound.length === 0) return false;
    for (const { threadId, botId } of unbound) state.threadBindings[threadId] = botId;
    saveState(state);
    return true;
  }

  function noteAssignment(threadId: string, coordinatorThreadId: string): void {
    const state = loadState();
    if (state.assignedBy[threadId] === coordinatorThreadId) return;
    state.assignedBy[threadId] = coordinatorThreadId;
    saveState(state);
  }

  // An archived thread ends the assignments it holds and the ones it handed out.
  function endAssignments(threadId: string): boolean {
    const state = loadState();
    const before = Object.keys(state.assignedBy).length;
    for (const [assigned, coordinator] of Object.entries(state.assignedBy)) {
      if (assigned === threadId || coordinator === threadId) delete state.assignedBy[assigned];
    }
    if (Object.keys(state.assignedBy).length === before) return false;
    saveState(state);
    return true;
  }

  function assignedBy(threadId: string): { threadId: string; name: string } | null {
    const state = loadState();
    const coordinatorThreadId = state.assignedBy[threadId];
    const botId = coordinatorThreadId ? state.threadBindings[coordinatorThreadId] : undefined;
    const bot = botId ? readUnaffiliatedBot(botId) : null;
    return bot ? { threadId: coordinatorThreadId!, name: bot.name } : null;
  }

  function threadBinding(threadId: string): string | null {
    return loadState().threadBindings[threadId] ?? null;
  }

  function allBindings(): Array<{ threadId: string; botId: string }> {
    return Object.entries(loadState().threadBindings).map(([threadId, botId]) => ({ threadId, botId }));
  }

  function rememberViewed(botId: string, threadId: string): boolean {
    const state = loadState();
    const now = Date.now();
    const viewChanged = state.lastViewed[botId] !== threadId;
    state.lastViewed[botId] = threadId;
    if (!state.specialThreads[threadId]) state.routingThreads[botId] = threadId;
    state.lastUsedAt[botId] = Math.max(now, state.lastUsedAt[botId] ?? 0);
    saveState(state);
    return viewChanged;
  }

  function touchUsed(botId: string, at: number = Date.now()): void {
    const state = loadState();
    const prev = state.lastUsedAt[botId] ?? 0;
    const wasSettled = state.settledBotIds.includes(botId);
    if (at <= prev && !wasSettled) return;
    state.lastUsedAt[botId] = Math.max(at, prev);
    if (wasSettled) {
      state.settledBotIds = state.settledBotIds.filter((id) => id !== botId);
    }
    saveState(state);
  }

  function allLastUsedAt(): Array<{ botId: string; lastUsedAt: number }> {
    return Object.entries(loadState().lastUsedAt).map(([botId, lastUsedAt]) => ({ botId, lastUsedAt }));
  }

  function setPinned(botId: string, pinned: boolean): string[] {
    const state = loadState();
    const has = state.pinnedBotIds.includes(botId);
    if (pinned && !has) {
      state.pinnedBotIds = [...state.pinnedBotIds, botId];
      saveState(state);
    } else if (!pinned && has) {
      state.pinnedBotIds = state.pinnedBotIds.filter((id) => id !== botId);
      saveState(state);
    }
    return state.pinnedBotIds;
  }

  function pinnedBotIds(): string[] {
    return loadState().pinnedBotIds;
  }

  function setSettled(botId: string, settled: boolean): string[] {
    const state = loadState();
    const has = state.settledBotIds.includes(botId);
    if (settled && !has) {
      state.settledBotIds = [...state.settledBotIds, botId];
      // Settling a bot unpins it
      state.pinnedBotIds = state.pinnedBotIds.filter((id) => id !== botId);
      saveState(state);
    } else if (!settled && has) {
      state.settledBotIds = state.settledBotIds.filter((id) => id !== botId);
      state.lastUsedAt[botId] = Math.max(Date.now(), state.lastUsedAt[botId] ?? 0);
      saveState(state);
    }
    return state.settledBotIds;
  }

  function settledBotIds(): string[] {
    return loadState().settledBotIds;
  }

  function setThreadSettled(threadId: string, settled: boolean): Array<{ threadId: string; settledAt: number }> {
    const state = loadState();
    if (settled) {
      state.settledThreads[threadId] = Date.now();
      saveState(state);
    } else if (state.settledThreads[threadId] !== undefined) {
      delete state.settledThreads[threadId];
      saveState(state);
    }
    return Object.entries(state.settledThreads).map(([id, settledAt]) => ({ threadId: id, settledAt }));
  }

  function allSettledThreads(): Array<{ threadId: string; settledAt: number }> {
    return Object.entries(loadState().settledThreads).map(([threadId, settledAt]) => ({ threadId, settledAt }));
  }

  function getDreamConfig(): DreamConfigDto {
    return loadState().dreamConfig;
  }

  function getDreamThreadId(): string | null {
    return loadState().dreamThreadId;
  }

  function retireDreamThread(threadId: string): void {
    forgetState({ threadIds: [threadId] });
    retiredDreamThreads.add(threadId);
  }

  function isDreamThread(threadId: string): boolean {
    return threadId === getDreamThreadId() || retiredDreamThreads.has(threadId);
  }

  function setDreamThreadId(threadId: string): void {
    const state = loadState();
    if (state.dreamThreadId === threadId) return;
    state.dreamThreadId = threadId;
    saveState(state);
  }

  function setDreamConfig(config: DreamConfigDto): DreamConfigDto {
    const state = loadState();
    state.dreamConfig = {
      enabled: Boolean(config.enabled),
      providerId: config.providerId.trim(),
      model: config.model.trim(),
      intervalMinutes: Math.max(5, Math.min(1440, Math.round(config.intervalMinutes || 60))),
    };
    saveState(state);
    return state.dreamConfig;
  }

  function getDreamState(botId: string): BotDreamState {
    const existing = loadState().dreamState[botId];
    if (existing) return existing;
    return { lastDreamAt: null, lastDreamSummary: null, lastDreamError: null, processedThreadSeq: {} };
  }

  function allDreamStates(): Array<{ botId: string; lastDreamAt: number | null; lastDreamSummary: string | null; lastDreamError: string | null }> {
    return Object.entries(loadState().dreamState).map(([botId, s]) => ({
      botId,
      lastDreamAt: s.lastDreamAt,
      lastDreamSummary: s.lastDreamSummary,
      lastDreamError: s.lastDreamError,
    }));
  }

  function updateDreamState(botId: string, patch: Partial<BotDreamState>): BotDreamState {
    const state = loadState();
    const prev: BotDreamState = state.dreamState[botId] ?? {
      lastDreamAt: null,
      lastDreamSummary: null,
      lastDreamError: null,
      processedThreadSeq: {},
    };
    const next: BotDreamState = {
      lastDreamAt: patch.lastDreamAt !== undefined ? patch.lastDreamAt : prev.lastDreamAt,
      lastDreamSummary: patch.lastDreamSummary !== undefined ? patch.lastDreamSummary : prev.lastDreamSummary,
      lastDreamError: patch.lastDreamError !== undefined ? patch.lastDreamError : prev.lastDreamError,
      processedThreadSeq: patch.processedThreadSeq
        ? { ...prev.processedThreadSeq, ...patch.processedThreadSeq }
        : prev.processedThreadSeq,
    };
    state.dreamState[botId] = next;
    saveState(state);
    return next;
  }

  function registerDreamSession(threadId: string, target: DreamSessionTarget): void {
    dreamSessions.set(threadId, target);
  }

  function getDreamSession(threadId: string): DreamSessionTarget | null {
    return dreamSessions.get(threadId) ?? null;
  }

  function clearDreamSession(threadId: string): void {
    dreamSessions.delete(threadId);
  }

  function stageDreamStart(token: string, target: DreamSessionTarget): void {
    const cutoff = Date.now() - 10 * 60 * 1000;
    for (const [k, v] of pendingDreams) {
      if (v.createdAt < cutoff) pendingDreams.delete(k);
    }
    pendingDreams.set(token, { ...target, createdAt: Date.now() });
  }

  function consumeDreamStart(token: string): DreamSessionTarget | null {
    const val = pendingDreams.get(token) ?? null;
    if (val) pendingDreams.delete(token);
    return val;
  }

  function routingThreadId(botId: string): string | null {
    return loadState().routingThreads[botId] ?? null;
  }

  function routingThreadIds(): string[] {
    return [...new Set(Object.values(loadState().routingThreads))];
  }

  // An archived thread is no longer where messages to its bot go; routing falls back to the bot's newest thread.
  function forgetRoutingTo(threadIds: readonly string[]): boolean {
    const gone = new Set(threadIds);
    const state = loadState();
    const stale = Object.entries(state.routingThreads).filter(([, threadId]) => gone.has(threadId));
    if (stale.length === 0) return false;
    for (const [botId] of stale) delete state.routingThreads[botId];
    saveState(state);
    return true;
  }

  function failureNoticed(threadId: string): boolean {
    return loadState().failureNotices[threadId] !== undefined;
  }

  function failureNoticeThreadIds(): string[] {
    return Object.keys(loadState().failureNotices);
  }

  function noteFailureNotice(threadId: string): void {
    const state = loadState();
    state.failureNotices[threadId] = Date.now();
    saveState(state);
  }

  function clearFailureNotices(threadIds: readonly string[]): boolean {
    const state = loadState();
    const cleared = threadIds.filter((id) => state.failureNotices[id] !== undefined);
    if (cleared.length === 0) return false;
    for (const id of cleared) delete state.failureNotices[id];
    saveState(state);
    return true;
  }

  function allLastViewed(): Array<{ botId: string; threadId: string }> {
    return Object.entries(loadState().lastViewed).map(([botId, threadId]) => ({ botId, threadId }));
  }

  // Called before spawning a thread whose start is then saved in state, so an unreadable state fails the call
  // before the thread exists.
  function assertStateReadable(): void {
    loadState();
  }

  function stageStart(token: string, start: Omit<PendingStart, "createdAt">): void {
    // Prune stale tokens older than 10 minutes
    const cutoff = Date.now() - 10 * 60 * 1000;
    for (const [key, value] of pendingStarts) {
      if (value.createdAt < cutoff) pendingStarts.delete(key);
    }
    pendingStarts.set(token, { ...start, createdAt: Date.now() });
  }

  // Binds the thread to the coordinator its start was staged for. The start stays staged when the binding
  // cannot be saved, so a later dispatch of the thread still binds it.
  function takeStart(token: string, threadId: string): PendingStart | null {
    const start = pendingStarts.get(token) ?? null;
    if (!start) return null;
    if (start.kind === "unaffiliated") bindThread(threadId, start.botId);
    pendingStarts.delete(token);
    return start;
  }

  function setThreadOrder(botId: string, threadIds: string[]): string[] {
    const deduped = [...new Set(threadIds.filter((t) => stateId.safeParse(t).success))];
    const state = loadState();
    state.threadOrder[botId] = deduped;
    saveState(state);
    return deduped;
  }

  function threadOrderForBot(botId: string): string[] {
    return loadState().threadOrder[botId] ?? [];
  }

  function allThreadOrders(): Array<{ botId: string; threadIds: string[] }> {
    return Object.entries(loadState().threadOrder).map(([botId, threadIds]) => ({ botId, threadIds }));
  }

  function setSpecialThread(input: {
    threadId: string;
    botId: string;
    name: string;
    icon: SpecialThreadIconId;
    color?: string;
    instruction: string;
    rolePrompt?: string;
  }): { record: SpecialThreadRecord; created: boolean } {
    const state = loadState();
    assertSpecialNameFree(state, input);
    const trimmedName = input.name.trim();
    const existing = state.specialThreads[input.threadId];
    const now = Date.now();
    const record: SpecialThreadRecord = {
      threadId: input.threadId,
      botId: input.botId,
      name: trimmedName,
      icon: input.icon,
      ...(input.color ? { color: input.color } : {}),
      instruction: input.instruction.trim(),
      ...(input.rolePrompt?.trim() ? { rolePrompt: input.rolePrompt.trim() } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    state.specialThreads[input.threadId] = record;
    delete state.settledThreads[input.threadId];
    if (!existing) {
      const currentOrder = state.threadOrder[input.botId] ?? [];
      state.threadOrder[input.botId] = [
        input.threadId,
        ...currentOrder.filter((id) => id !== input.threadId),
      ];
    }
    saveState(state);
    return { record, created: !existing };
  }

  // Throws when another Special thread of the bot has the name (case-insensitive), as setSpecialThread would.
  function assertSpecialNameFree(
    state: RuntimeState,
    input: { threadId?: string; botId: string; name: string },
  ): void {
    const lowerName = input.name.trim().toLowerCase();
    const duplicate = Object.values(state.specialThreads).find(
      (s) => s.botId === input.botId && s.threadId !== input.threadId && s.name.toLowerCase() === lowerName,
    );
    if (duplicate) {
      throw new Error(
        `A Special thread named "${duplicate.name}" (${duplicate.threadId}) already exists on this bot. Pick a unique name.`,
      );
    }
  }

  // Without a threadId, for a Special thread not yet spawned.
  function assertSpecialThreadSavable(input: { threadId?: string; botId: string; name: string }): void {
    assertSpecialNameFree(loadState(), input);
  }

  function removeSpecialThread(threadId: string): boolean {
    const state = loadState();
    const record = state.specialThreads[threadId];
    if (!record) return false;
    delete state.specialThreads[threadId];
    // The demoted thread is regular again; if the user is on it, route there.
    if (state.lastViewed[record.botId] === threadId) state.routingThreads[record.botId] = threadId;
    saveState(state);
    return true;
  }

  function getSpecialThread(threadId: string): SpecialThreadRecord | null {
    return loadState().specialThreads[threadId] ?? null;
  }

  function listSpecialThreadsForBot(botId: string): SpecialThreadRecord[] {
    return Object.values(loadState().specialThreads)
      .filter((s) => s.botId === botId)
      .sort((a, b) => a.createdAt - b.createdAt || a.name.localeCompare(b.name));
  }

  function allSpecialThreads(): SpecialThreadRecord[] {
    return Object.values(loadState().specialThreads).sort(
      (a, b) => a.createdAt - b.createdAt || a.name.localeCompare(b.name),
    );
  }

  function stageComposeTarget(botId: string | null, projectId: string | null): void {
    if (!botId || !projectId) {
      stagedCompose = null;
      return;
    }
    stagedCompose = { botId, projectId, expiresAt: Date.now() + 10 * 60 * 1000 };
  }

  // Binds the thread to the coordinator staged for it, if any. It stays staged when the binding cannot be saved.
  function takeComposeTarget(projectId: string, threadId: string): string | null {
    if (!stagedCompose) return null;
    // A target held for its thread waits however long that thread does; staging another replaces it.
    if (!stagedCompose.threadId && Date.now() > stagedCompose.expiresAt) {
      stagedCompose = null;
      return null;
    }
    if (stagedCompose.projectId !== projectId || (stagedCompose.threadId ?? threadId) !== threadId) return null;
    const { botId } = stagedCompose;
    const exists = readUnaffiliatedBot(botId) !== null;
    try {
      if (exists) bindThread(threadId, botId);
    } catch (error) {
      holdComposeTarget(projectId, threadId);
      throw error;
    }
    stagedCompose = null;
    return exists ? botId : null;
  }

  function holdComposeTarget(projectId: string, threadId: string): void {
    if (stagedCompose?.projectId === projectId) stagedCompose.threadId ??= threadId;
  }

  return {
    rootDir,
    readProjectBot,
    ensureProjectBot,
    updateProjectBot,
    readUnaffiliatedBot,
    listUnaffiliatedBots,
    createUnaffiliatedBot,
    updateUnaffiliatedBot,
    deleteUnaffiliatedBot,
    forgetState,
    referencedThreadIds,
    updateBotMemory,
    backupMemory,
    pruneOrphanBackups,
    bindThread,
    inheritBindings,
    threadBinding,
    noteAssignment,
    endAssignments,
    assignedBy,
    allBindings,
    rememberViewed,
    routingThreadId,
    routingThreadIds,
    forgetRoutingTo,
    failureNoticed,
    failureNoticeThreadIds,
    noteFailureNotice,
    clearFailureNotices,
    allLastViewed,
    touchUsed,
    allLastUsedAt,
    setPinned,
    pinnedBotIds,
    setSettled,
    settledBotIds,
    setThreadSettled,
    allSettledThreads,
    setThreadOrder,
    threadOrderForBot,
    allThreadOrders,
    setSpecialThread,
    assertSpecialThreadSavable,
    removeSpecialThread,
    getSpecialThread,
    listSpecialThreadsForBot,
    allSpecialThreads,
    getDreamConfig,
    setDreamConfig,
    getDreamThreadId,
    retireDreamThread,
    isDreamThread,
    setDreamThreadId,
    getDreamState,
    allDreamStates,
    updateDreamState,
    registerDreamSession,
    getDreamSession,
    clearDreamSession,
    stageDreamStart,
    consumeDreamStart,
    assertStateReadable,
    assertRewritable,
    stageStart,
    takeStart,
    stageComposeTarget,
    takeComposeTarget,
    holdComposeTarget,
  };
}

export type BotStore = ReturnType<typeof createBotStore>;
