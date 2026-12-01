import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  createFakePluginHost,
  makeMessageDispatchHookContext,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { createProjectBotsServer, type BotRecordDto } from "../server";
import { projectBotHash, projectBotIdForPath } from "../lib/bot-file";
import { COMPACT_TRIGGER_CHARS } from "../lib/dream-runner";
import { sendFromThread } from "../lib/messaging";

type Project = Awaited<ReturnType<BbPluginApi["sdk"]["projects"]["get"]>>;

function makeProject(id: string, name: string, path: string): Project {
  return {
    id,
    name,
    kind: "standard",
    gitRemoteUrl: null,
    createdAt: 1,
    updatedAt: 1,
    sources: [
      {
        id: `src_${id}`,
        projectId: id,
        hostId: "host_1",
        path,
        type: "local_path",
        isDefault: true,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  };
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0)) {
    await fn();
  }
});

async function setup() {
  const rootDir = mkdtempSync(join(tmpdir(), "bb-project-bots-test-"));
  const alpha = makeProject("proj_alpha", "Alpha App", "/work/alpha");
  const beta = makeProject("proj_beta", "Beta Lib", "/work/beta");
  const personal: Project = {
    id: "proj_personal",
    name: "Personal",
    kind: "personal",
    gitRemoteUrl: null,
    createdAt: 1,
    updatedAt: 1,
    sources: [],
  };

  const threads = new Map<string, ReturnType<typeof makeThreadResponse>>();
  const outlines = new Map<string, { items: Array<{ id: string; role: "user" | "assistant"; preview: string; attachmentSummary: null }>; maxSeq: number }>();
  const queuedByThread = new Map<string, Array<{ id: string; threadId: string; state: "waiting"; initiator: "user" | "agent"; senderThreadId: string | null; sendAt: null; createdAt: number; updatedAt: number; waitingOn: { kind: "thread-busy" } | null; content: Array<{ type: "text"; text: string; mentions: [] }> }>>();
  let seq = 0;
  const sendMock = vi.fn(async () => ({ ok: true as const, delivery: "sent" as const }));
  const spawnMock = vi.fn(async (args: { projectId: string; visibility?: string }) => {
    const id = `thr_spawn_${++seq}`;
    const thread = makeThreadResponse({
      id,
      projectId: args.projectId,
      visibility: (args.visibility as "visible" | "hidden" | undefined) ?? "visible",
    });
    threads.set(id, thread);
    return thread;
  });
  const waitMock = vi.fn(async ({ threadId }: { threadId: string }) => ({
    matched: true as const,
    target: { kind: "status" as const, status: "idle" as const },
    threadId,
    status: "idle" as const,
  }));
  const archiveMock = vi.fn(async () => ({ ok: true as const }));
  const clearContextMock = vi.fn(async () => ({ ok: true as const }));
  const updateThreadMock = vi.fn(async () => ({ ok: true as const }));

  // Like the host: filters by archived/projectId/threadIds and leaves hidden threads out unless asked, then pages by offset/limit.
  const listThreads = async (args?: { archived?: boolean; projectId?: string; threadIds?: readonly string[]; includeHidden?: boolean; offset?: number; limit?: number }) =>
    [...threads.values()]
      .filter((t) => (args?.archived ? t.archivedAt !== null : t.archivedAt === null) && (!args?.projectId || t.projectId === args.projectId) && (!args?.threadIds || args.threadIds.includes(t.id)) && (args?.includeHidden || t.visibility !== "hidden"))
      .slice(args?.offset ?? 0, (args?.offset ?? 0) + (args?.limit ?? 50));

  // Like the host: the listed threads that exist, archived and hidden ones included
  const listDescendants = async ({ threadIds }: { threadIds: readonly string[] }) => ({
    threads: threadIds.filter((id) => threads.has(id)).map((threadId) => ({ threadId, descendantIds: [] })),
  });

  const host = createFakePluginHost({
    pluginId: "bb-project-bots",
    agentSkillIds: ["project-bots", "inbox"],
    sdk: {
      projects: {
        list: async (args) => (args?.includePersonal ? [alpha, beta, personal] : [alpha, beta]),
        get: async ({ projectId }) => {
          const found = [alpha, beta, personal].find((p) => p.id === projectId);
          if (!found) throw new Error(`Missing project ${projectId}`);
          return found;
        },
      },
      hosts: {
        list: async () => [{ id: "host_1", name: "Local", status: "connected" }],
      },
      threads: {
        list: listThreads,
        get: async ({ threadId }) => {
          const t = threads.get(threadId);
          if (!t) throw new Error(`Missing thread ${threadId}`);
          return t;
        },
        conversationOutline: async ({ threadId }) => outlines.get(threadId) ?? { items: [], maxSeq: 0 },
        defaultExecutionOptions: async () => null,
        queue: {
          list: async () => [...queuedByThread.values()].flat() as never,
        },
        queuedMessages: {
          list: async ({ threadId }) => (queuedByThread.get(threadId) ?? []) as never,
        },
        experimental_listDescendants: listDescendants,
        send: sendMock,
        spawn: spawnMock,
        wait: waitMock,
        archive: archiveMock,
        clearContext: clearContextMock,
        update: updateThreadMock,
      },
    },
  });

  await createProjectBotsServer({ rootDir })(host.bb);
  cleanups.push(async () => {
    await host.harness.lifecycle.dispose();
    rmSync(rootDir, { recursive: true, force: true });
  });

  return { rootDir, alpha, beta, personal, threads, listThreads, listDescendants, outlines, queuedByThread, host, sendMock, spawnMock, waitMock, archiveMock, clearContextMock, updateThreadMock };
}

describe("bb-project-bots server", () => {
  it("shows generated project bots and auto-creates <hash6>.md on first thread entry", async () => {
    const { rootDir, alpha, threads, host } = await setup();
    const expectedFile = join(rootDir, `${projectBotHash("/work/alpha")}.md`);

    // Before entering a thread: preview exists, file does NOT exist yet
    const initial = (await host.harness.behavior.callRpc("sidebar_state", null)) as {
      projectBots: BotRecordDto[];
    };
    expect(initial.projectBots).toHaveLength(2);
    const alphaPreview = initial.projectBots.find((b) => b.projectId === alpha.id)!;
    expect(alphaPreview.materialized).toBe(false);
    expect(alphaPreview.filePath).toBe(expectedFile);
    expect(existsSync(expectedFile)).toBe(false);

    // First time entering a thread of Alpha -> auto-generates <hash6>.md!
    threads.set("thr_a1", makeThreadResponse({ id: "thr_a1", projectId: alpha.id }));
    const viewed = (await host.harness.behavior.callRpc("conversation_viewed", { threadId: "thr_a1" })) as {
      botId: string | null;
      materializedNow: boolean;
    };
    expect(viewed.materializedNow).toBe(true);
    expect(existsSync(expectedFile)).toBe(true);

    const diskContent = readFileSync(expectedFile, "utf8");
    expect(diskContent).toContain("projectId: proj_alpha");
    expect(diskContent).toContain("name: Alpha App");
    expect(diskContent).toContain("## Facts");
    expect(diskContent).toContain("## Lessons");
    expect(diskContent).toContain("## Preferences");

    // Second view does not re-materialize
    const viewed2 = (await host.harness.behavior.callRpc("conversation_viewed", { threadId: "thr_a1" })) as {
      materializedNow: boolean;
    };
    expect(viewed2.materializedNow).toBe(false);
  });

  it("updates project bot markdown memory via update_memory_state tool", async () => {
    const { rootDir, alpha, threads, host } = await setup();
    threads.set("thr_a1", makeThreadResponse({ id: "thr_a1", projectId: alpha.id }));

    const res = await host.harness.behavior.callAgentTool(
      "update_memory_state",
      { action: "lesson", text: "Always run migrations before tests" },
      { threadId: "thr_a1", projectId: alpha.id },
    );
    const parsed = JSON.parse(String(res)) as { changed: boolean; filePath: string };
    expect(parsed.changed).toBe(true);
    expect(parsed.filePath).toBe(join(rootDir, `${projectBotHash("/work/alpha")}.md`));
    expect(readFileSync(parsed.filePath, "utf8")).toContain("- Always run migrations before tests");
  });

  it("binds a started coordinator thread even when its start token was pruned during a slow spawn", async () => {
    const { personal, host, spawnMock } = await setup();
    const chief = (await host.harness.behavior.callRpc("bot_create_unaffiliated", {
      name: "Chief",
      role: "Coordinator",
      avatar: { color: "#6d5efc", shape: "blob", expression: "curious", motion: "calm" },
    })) as BotRecordDto;
    const create = () =>
      host.harness.behavior.callRpc("conversation_create", {
        kind: "unaffiliated",
        botId: chief.id,
        request: {
          projectId: personal.id,
          providerId: "pi",
          model: "test",
          reasoningLevel: "high",
          permissionMode: "accept-edits",
          executionInputSources: {},
          environment: { type: "host", hostId: "host_1", workspace: { type: "personal" } },
          input: [{ type: "text", text: "Hi", mentions: [] }],
        },
      }) as Promise<{ threadId: string }>;
    const spawn = spawnMock.getMockImplementation()!;
    spawnMock.mockImplementationOnce(async (args) => {
      // Eleven minutes pass, and another start prunes this one's token
      const now = Date.now() + 11 * 60_000;
      vi.spyOn(Date, "now").mockReturnValue(now);
      await create();
      return spawn(args);
    });
    const bindings = async () =>
      ((await host.harness.behavior.callRpc("sidebar_state", null)) as { threadBindings: Array<{ threadId: string; botId: string }> }).threadBindings;
    try {
      const slow = await create();
      expect(await bindings()).toContainEqual({ threadId: slow.threadId, botId: chief.id });

      // The same for a thread a bot message starts
      const scout = (await host.harness.behavior.callRpc("bot_create_unaffiliated", {
        name: "Scout",
        role: "Coordinator",
        avatar: { color: "#6d5efc", shape: "blob", expression: "curious", motion: "calm" },
      })) as BotRecordDto;
      spawnMock.mockImplementationOnce(async (args) => {
        vi.spyOn(Date, "now").mockReturnValue(Date.now() + 11 * 60_000);
        await create();
        return spawn(args);
      });
      const sent = JSON.parse(
        String(await host.harness.behavior.callAgentTool("message", { to: scout.id, text: "Status?", newThread: true }, { threadId: slow.threadId, projectId: personal.id })),
      ) as { threadId: string };
      expect(await bindings()).toContainEqual({ threadId: sent.threadId, botId: scout.id });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("creates unaffiliated coordinator bots in their own directory and delivers bot-to-bot messages via RPC", async () => {
    const { rootDir, personal, host, spawnMock } = await setup();

    const chief = (await host.harness.behavior.callRpc("bot_create_unaffiliated", {
      name: "Chief",
      role: "Coordinator",
      avatar: { color: "#6d5efc", shape: "blob", expression: "curious", motion: "calm" },
    })) as BotRecordDto;

    expect(chief.kind).toBe("unaffiliated");
    expect(chief.directoryPath).toBe(join(rootDir, "unaffiliated", chief.id));
    expect(existsSync(join(chief.directoryPath!, "bot.md"))).toBe(true);
    expect(existsSync(join(chief.directoryPath!, "goals.md"))).toBe(false);

    // Start a conversation with Chief
    const created = (await host.harness.behavior.callRpc("conversation_create", {
      kind: "unaffiliated",
      botId: chief.id,
      request: {
        projectId: personal.id,
        providerId: "pi",
        model: "test",
        reasoningLevel: "high",
        permissionMode: "accept-edits",
        executionInputSources: {
          providerId: "explicit",
          model: "explicit",
          reasoningLevel: "explicit",
          permissionMode: "explicit",
        },
        environment: { type: "host", hostId: "host_1", workspace: { type: "personal" } },
        input: [{ type: "text", text: "Ship Alpha v2", mentions: [] }],
      },
    })) as { threadId: string };

    // Configure agent for Chief's thread -> coordinator-only instructions (no manage_goals or message_bot)
    const cfg = await host.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: created.threadId },
        project: { id: personal.id, kind: "personal", name: personal.name },
      }),
    );
    expect(cfg.tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(["update_memory_state", "list_bots", "inspect_bot", "message"]),
    );
    expect(cfg.tools.map((t) => t.name)).not.toContain("message_bot");
    expect(cfg.tools.map((t) => t.name)).not.toContain("manage_goals");
    expect(cfg.skills).toEqual(expect.arrayContaining(["project-bots", "inbox"]));
    expect(cfg.instructions).toContain("unaffiliated coordinator bot");
    expect(cfg.instructions).toContain("do **NOT** perform direct repository work");

    // Chief discovers Alpha App's project bot
    const listRes = JSON.parse(
      String(
        await host.harness.behavior.callAgentTool("list_bots", {}, { threadId: created.threadId, projectId: personal.id }),
      ),
    );
    expect(listRes.total).toBe(3); // Chief + Alpha + Beta

    // Deliver message via unified message({ to, text }) tool -> auto-spawns a thread in Alpha & materializes its <hash6>.md
    const msgRes = JSON.parse(
      String(
        await host.harness.behavior.callAgentTool(
          "message",
          { to: "Alpha App", text: "Please prepare the v2 release." },
          { threadId: created.threadId, projectId: personal.id },
        ),
      ),
    ) as { botId: string; botName: string; threadId: string; spawned: boolean };
    expect(msgRes.spawned).toBe(true);
    expect(msgRes.botName).toBe("Alpha App");
    expect(spawnMock).toHaveBeenCalledTimes(2); // 1 for Chief's thread + 1 auto-spawned for Alpha
    expect(spawnMock.mock.calls[1]![0]).toMatchObject({ projectId: "proj_alpha" });
    expect(spawnMock.mock.calls[1]![0]).not.toHaveProperty("startedOnBehalfOf");
    expect(existsSync(join(rootDir, `${projectBotHash("/work/alpha")}.md`))).toBe(true);

    // Messaging an unaffiliated bot with no thread auto-spawns a personal thread on Chief's behalf
    const scout = (await host.harness.behavior.callRpc("bot_create_unaffiliated", {
      name: "Scout",
      role: "Researcher",
      avatar: { color: "#6d5efc", shape: "blob", expression: "curious", motion: "calm" },
    })) as BotRecordDto;
    const scoutRes = JSON.parse(
      String(
        await host.harness.behavior.callAgentTool(
          "message",
          { to: scout.id, text: "Research release risks." },
          { threadId: created.threadId, projectId: personal.id },
        ),
      ),
    ) as { botId: string; spawned: boolean };
    expect(scoutRes).toMatchObject({ botId: scout.id, spawned: true });
    expect(spawnMock).toHaveBeenCalledTimes(3);
    expect(spawnMock.mock.calls[2]![0]).toMatchObject({ projectId: personal.id });
    expect(spawnMock.mock.calls[2]![0]).not.toHaveProperty("startedOnBehalfOf");
  });

  it("supports bb project-bots list CLI", async () => {
    const { host } = await setup();
    const res = await host.harness.behavior.runCli(["list", "--json"]);
    expect(res.exitCode).toBe(0);
    const data = JSON.parse(res.stdout!);
    expect(data.total).toBe(2);
    expect(data.bots.map((b: { name: string }) => b.name)).toEqual(["Alpha App", "Beta Lib"]);
  });

  it("deep-link compose staging binds the next personal thread to the unaffiliated bot", async () => {
    const { personal, threads, host } = await setup();
    const chief = (await host.harness.behavior.callRpc("bot_create_unaffiliated", {
      name: "Chief",
      role: "Coordinator",
      avatar: { color: "#6d5efc", shape: "blob", expression: "curious", motion: "calm" },
    })) as BotRecordDto;

    await host.harness.behavior.callRpc("stage_compose_start", { botId: chief.id });

    // Simulate BB creating a personal thread from the native compose screen
    const thread = makeThreadResponse({ id: "thr_compose_1", projectId: personal.id });
    threads.set(thread.id, thread);
    await host.harness.behavior.emitThreadEvent("thread.created", { thread });

    const info = (await host.harness.behavior.callRpc("thread_bot_info", { threadId: thread.id })) as {
      bot: BotRecordDto | null;
    };
    expect(info.bot?.id).toBe(chief.id);

    // Subsequent personal thread is NOT captured (staged target was consumed)
    const thread2 = makeThreadResponse({ id: "thr_compose_2", projectId: personal.id });
    threads.set(thread2.id, thread2);
    await host.harness.behavior.emitThreadEvent("thread.created", { thread: thread2 });
    const info2 = (await host.harness.behavior.callRpc("thread_bot_info", { threadId: thread2.id })) as {
      bot: BotRecordDto | null;
    };
    expect(info2.bot).toBeNull();
  });

  it("supports pinning bots, caches real project paths for agents.configure, and runs Dream Mode on one visible thread under top unaffiliated bot with /new", async () => {
    const { alpha, beta, threads, outlines, host, spawnMock, sendMock, archiveMock, clearContextMock } = await setup();

    // Create an unaffiliated bot so Dream thread attaches under it
    const chief = (await host.harness.behavior.callRpc("bot_create_unaffiliated", {
      name: "Chief",
      role: "Coordinator",
      avatar: { color: "#6d5efc", shape: "blob", expression: "curious", motion: "calm" },
    })) as BotRecordDto;

    // agents.configure resolves real filesystem path (/work/alpha), NOT project.id!
    threads.set("thr_alpha_1", makeThreadResponse({ id: "thr_alpha_1", projectId: alpha.id, status: "idle", updatedAt: Date.now() }));
    const cfg = await host.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: "thr_alpha_1" },
        project: { id: alpha.id, kind: "standard", name: alpha.name },
      }),
    );
    expect(cfg.instructions).toContain("Project path: /work/alpha");
    expect(cfg.instructions).toContain("trust **instructions > code > memory**");

    // Pinning persists in sidebar_state
    const alphaBotId = `projbot_${projectBotHash("/work/alpha")}`;
    await host.harness.behavior.callRpc("bot_pin_set", { botId: alphaBotId, pinned: true });
    const state = (await host.harness.behavior.callRpc("sidebar_state", null)) as { pinnedBotIds: string[] };
    expect(state.pinnedBotIds).toContain(alphaBotId);

    // Configure Dream Mode provider & model
    await host.harness.behavior.callRpc("dream_config_set", {
      enabled: true,
      providerId: "pi",
      model: "claude-sonnet-4-5",
      intervalMinutes: 60,
    });

    // Seed an unprocessed conversation outline for Alpha and Beta
    outlines.set("thr_alpha_1", {
      maxSeq: 4,
      items: [
        { id: "m1", role: "user", preview: "Remember we always use uv instead of python directly.", attachmentSummary: null },
        { id: "m2", role: "assistant", preview: "Got it, using uv.", attachmentSummary: null },
      ],
    });
    threads.set("thr_beta_1", makeThreadResponse({ id: "thr_beta_1", projectId: beta.id, status: "idle", updatedAt: Date.now() }));
    outlines.set("thr_beta_1", {
      maxSeq: 2,
      items: [{ id: "m3", role: "user", preview: "Beta uses Rust 1.82.", attachmentSummary: null }],
    });

    const dream1 = (await host.harness.behavior.callRpc("dream_run_now", {
      kind: "project",
      botId: alphaBotId,
      projectId: alpha.id,
      force: false,
    })) as { status: string; processedConversations: number };
    expect(dream1.status).toBe("completed");
    expect(dream1.processedConversations).toBe(1);
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(spawnMock.mock.calls[0]![0]).toMatchObject({ visibility: "visible" });
    expect(archiveMock).not.toHaveBeenCalled();
    expect(clearContextMock).toHaveBeenCalledTimes(0);

    // Dream thread is bound under top-most unaffiliated bot ("Chief")
    const afterDream1 = (await host.harness.behavior.callRpc("sidebar_state", null)) as {
      dreamThreadId: string | null;
      threadBindings: Array<{ threadId: string; botId: string }>;
    };
    expect(afterDream1.dreamThreadId).toBeTruthy();
    expect(afterDream1.threadBindings).toContainEqual({ threadId: afterDream1.dreamThreadId, botId: chief.id });

    // Second bot ("Beta") REUSES the same visible Dream thread: calls clearContext before sending (preserves history above)
    const betaBotId = `projbot_${projectBotHash("/work/beta")}`;
    const dreamBeta = (await host.harness.behavior.callRpc("dream_run_now", {
      kind: "project",
      botId: betaBotId,
      projectId: beta.id,
      force: false,
    })) as { status: string; processedConversations: number };
    expect(dreamBeta.status).toBe("completed");
    expect(spawnMock).toHaveBeenCalledTimes(1); // still only 1 Dream thread!
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(clearContextMock).toHaveBeenCalledTimes(1);

    // Re-running Alpha with no new turns skips cleanly (maxSeq already processed)
    const dream2 = (await host.harness.behavior.callRpc("dream_run_now", {
      kind: "project",
      botId: alphaBotId,
      projectId: alpha.id,
      force: false,
    })) as { status: string; processedConversations: number };
    expect(dream2.status).toBe("skipped");
    expect(dream2.processedConversations).toBe(0);
  });

  it("a failed host read is an error, never a thread without a bot", async () => {
    const { alpha, threads, listThreads, host, sendMock } = await setup();
    const alphaBotId = `projbot_${projectBotHash("/work/alpha")}`;
    threads.set("thr_alpha_1", makeThreadResponse({ id: "thr_alpha_1", projectId: alpha.id }));
    threads.set("thr_target", makeThreadResponse({ id: "thr_target", projectId: alpha.id }));
    const getThread = host.bb.sdk.threads.get;
    // threads.get fails while listings work: the owner is still read, from the listing
    host.harness.sdk.stub("threads.get", (async () => {
      throw new Error("host unavailable");
    }) as never);
    const read = JSON.parse(
      String(await host.harness.behavior.callAgentTool("update_memory_state", { action: "read" }, { threadId: "thr_alpha_1", projectId: alpha.id })),
    ) as { botId: string };
    expect(read.botId).toBe(alphaBotId);
    expect(await host.harness.behavior.callRpc("conversation_viewed", { threadId: "thr_alpha_1" })).toMatchObject({ botId: alphaBotId });

    // Listings fail: every reader says the host failed, and nothing is sent unattributed
    host.harness.sdk.stub("threads.get", getThread as never);
    host.harness.sdk.stub("threads.list", (async (args: Parameters<typeof listThreads>[0]) => {
      if (args?.threadIds?.includes("thr_alpha_1")) throw new Error("host unavailable");
      return listThreads(args);
    }) as never);
    await expect(host.harness.behavior.callAgentTool("update_memory_state", { action: "read" }, { threadId: "thr_alpha_1", projectId: alpha.id })).rejects.toThrow(/host unavailable/);
    await expect(host.harness.behavior.callRpc("conversation_viewed", { threadId: "thr_alpha_1" })).rejects.toThrow(/host unavailable/);
    const sent = await host.harness.behavior.callAgentTool("message", { to: "thr_target", text: "Status?" }, { threadId: "thr_alpha_1", projectId: alpha.id }).catch((error: Error) => error.message);
    expect(JSON.stringify(sent)).toContain("host unavailable");
    expect(sendMock).not.toHaveBeenCalled();
  });

  it("refuses a compaction that adds an entry, and keeps the memory it replaced", async () => {
    const { alpha, threads, host, waitMock, rootDir } = await setup();
    const alphaBotId = `projbot_${projectBotHash("/work/alpha")}`;
    threads.set("thr_alpha_1", makeThreadResponse({ id: "thr_alpha_1", projectId: alpha.id }));
    const memoryTool = (threadId: string, projectId: string, input: Record<string, unknown>) =>
      host.harness.behavior.callAgentTool("update_memory_state", input, { threadId, projectId });
    const memoryOf = async () =>
      (JSON.parse(String(await memoryTool("thr_alpha_1", alpha.id, { action: "read" }))) as { memory: string }).memory;
    const refused: string[] = [];
    let condensed = "";
    let done = false;
    let release = () => {};
    const memoryRead = new Promise<void>((resolve) => (release = resolve));
    // A fake Dream agent that first invents a claim, then condenses what is there
    waitMock.mockImplementation(async ({ threadId }: { threadId: string }) => {
      await memoryRead;
      // A write that changes nothing leaves the memory the agent's own to no one: the next write still backs it up
      await memoryTool(threadId, "proj_personal", { action: "forget", text: "No such entry" }).catch(() => {});
      // Two writes in a row: the second overwrites only the agent's own write, so it needs no backup
      const forgot = JSON.parse(String(await memoryTool(threadId, "proj_personal", { action: "forget", text: "Old entry" }))) as { summary: string };
      // It reports what the forget removed, though the checked body is saved whole
      expect(forgot.summary).toContain("Old entry");
      await memoryTool(threadId, "proj_personal", { action: "forget", text: "Older entry" });
      const { memory } = JSON.parse(String(await memoryTool(threadId, "proj_personal", { action: "read" }))) as { memory: string };
      const tagged = memory.split("\n").find((line) => line.includes("list_wiki_repos"))!;
      const tag = tagged.match(/\[[^\]]+\]/)![0];
      for (const input of [
        { action: "fact", text: "Devin MCP works from Chief of Staff" },
        // Forgetting a line would join its condition to the line above
        { action: "forget", text: "Restart the queue" },
        { action: "replace", text: `## Facts\n${tagged}\n- Devin MCP works from Chief of Staff, list_wiki_repos returns 4 repos ${tag}\n\n## Lessons\n\n## Preferences\n` },
      ]) {
        await memoryTool(threadId, "proj_personal", input).then(
          () => {},
          (error: Error) => refused.push(error.message),
        );
      }
      // The bot writes after the agent's first write; the agent reads it and drops it too
      await memoryTool("thr_alpha_1", alpha.id, { action: "fact", text: "Written mid-run" });
      await memoryTool(threadId, "proj_personal", { action: "read" });
      condensed = `## Facts\n${tagged}\n\n## Lessons\n\n## Preferences\n`;
      await memoryTool(threadId, "proj_personal", { action: "replace", text: condensed });
      // Forgetting the bot's writes without a read backs them up once; the second forget is on the agent's own write
      await memoryTool("thr_alpha_1", alpha.id, { action: "fact", text: "Late fact" });
      await memoryTool("thr_alpha_1", alpha.id, { action: "fact", text: "Later fact" });
      for (const text of ["Late fact", "Later fact"]) await memoryTool(threadId, "proj_personal", { action: "forget", text });
      // A write that fails changes nothing, so it backs up nothing, even over the bot's newer write
      await memoryTool("thr_alpha_1", alpha.id, { action: "fact", text: "Last fact" });
      await memoryTool(threadId, "proj_personal", { action: "forget", text: "Last" }).catch(() => {});
      done = true;
      return { matched: true as const, target: { kind: "status" as const, status: "idle" as const }, threadId, status: "idle" as const };
    });
    await host.harness.behavior.callRpc("dream_config_set", { enabled: false, providerId: "pi", model: "test", intervalMinutes: 60 });

    await memoryTool("thr_alpha_1", alpha.id, { action: "fact", text: "Old entry" });
    await memoryTool("thr_alpha_1", alpha.id, { action: "fact", text: "Older entry" });
    await memoryTool("thr_alpha_1", alpha.id, { action: "fact", text: "Devin MCP list_wiki_repos fails from Chief of Staff" });
    await memoryTool("thr_alpha_1", alpha.id, { action: "append", text: "x".repeat(9700) });
    await memoryTool("thr_alpha_1", alpha.id, { action: "append", text: "- Restart the queue\n  only if it hangs" });
    const original = await memoryOf();
    release();
    await vi.waitFor(() => expect(done).toBe(true));
    // The condensed body with only the bot's last write on top, nothing invented
    expect((await memoryOf()).replace(/- Last fact.*\n/, "")).toBe(condensed);

    expect(refused).toHaveLength(3);
    // It names the refused blocks without repeating the whole large paragraph
    expect(refused[1].length).toBeLessThan(1000);
    expect(refused[2]).toContain("returns 4 repos");
    // Each memory a compaction write overwrote that the agent had not written is kept on disk: the one it
    // started from (what it forgot included) and each one with a bot's write
    const backupDir = join(rootDir, "compaction-backups", alphaBotId);
    const backups = readdirSync(backupDir).map((file) => readFileSync(join(backupDir, file), "utf8"));
    expect(backups).toHaveLength(3);
    expect(backups).toContain(original);
    expect(backups.some((memory) => memory.includes("Written mid-run"))).toBe(true);
    expect(backups.some((memory) => memory.includes("Late fact") && memory.includes("Later fact"))).toBe(true);
  });

  it("keeps no compaction backup for a write the bot file then refuses", async () => {
    const { alpha, threads, host, waitMock, rootDir } = await setup();
    threads.set("thr_alpha_1", makeThreadResponse({ id: "thr_alpha_1", projectId: alpha.id }));
    const memoryTool = (threadId: string, projectId: string, input: Record<string, unknown>) =>
      host.harness.behavior.callAgentTool("update_memory_state", input, { threadId, projectId });
    const alphaBotId = projectBotIdForPath("/work/alpha");
    const file = join(rootDir, `${projectBotHash("/work/alpha")}.md`);
    let refused: unknown = null;
    waitMock.mockImplementationOnce(async ({ threadId }: { threadId: string }) => {
      // The file is hand-edited during the run
      writeFileSync(file, readFileSync(file, "utf8").replace(/^soul: /m, "model: opus\nsoul: "));
      await memoryTool(threadId, "proj_personal", { action: "forget", text: "Old entry" }).catch((error: unknown) => (refused = error));
      return { matched: true as const, target: { kind: "status" as const, status: "idle" as const }, threadId, status: "idle" as const };
    });
    await host.harness.behavior.callRpc("dream_config_set", { enabled: false, providerId: "pi", model: "test", intervalMinutes: 60 });
    await memoryTool("thr_alpha_1", alpha.id, { action: "fact", text: "Old entry" });
    await memoryTool("thr_alpha_1", alpha.id, { action: "append", text: "x".repeat(9700) });
    await vi.waitFor(() => expect(refused).toBeInstanceOf(Error));
    expect(existsSync(join(rootDir, "compaction-backups", alphaBotId))).toBe(false);
  });

  it("compacts memory near or over the limit through a Dream run, even with Dream Mode off", async () => {
    const { alpha, beta, personal, threads, outlines, host, spawnMock, sendMock, waitMock, rootDir } = await setup();
    threads.set("thr_alpha_1", makeThreadResponse({ id: "thr_alpha_1", projectId: alpha.id, status: "idle", updatedAt: Date.now() }));
    outlines.set("thr_alpha_1", { maxSeq: 2, items: [{ id: "m1", role: "user", preview: "conversation-preview", attachmentSummary: null }] });
    threads.set("thr_beta_1", makeThreadResponse({ id: "thr_beta_1", projectId: beta.id }));
    const memoryTool = (threadId: string, projectId: string, input: Record<string, unknown>) =>
      host.harness.behavior.callAgentTool("update_memory_state", input, { threadId, projectId });
    // Dropping every entry condenses without adding anything
    const compacted = "## Facts\n\n## Lessons\n\n## Preferences\n";
    let keptLine = "";
    // The Dream agent condenses memory while the run waits for it
    let concurrentWrite: (() => Promise<unknown>) | null = null;
    waitMock.mockImplementation(async ({ threadId }: { threadId: string }) => {
      if (concurrentWrite) {
        // The bot writes during the run; a replace from the stale prompt is rejected, so the agent reads and folds it in
        await concurrentWrite();
        // A write of the agent's own on top of the bot's does not make its stale body current
        await memoryTool(threadId, "proj_personal", { action: "forget", text: "Stale entry" });
        const rejected = await memoryTool(threadId, "proj_personal", { action: "replace", text: compacted }).then(() => false, () => true);
        if (rejected) {
          const { memory } = JSON.parse(String(await memoryTool(threadId, "proj_personal", { action: "read" }))) as { memory: string };
          // The bot's entry is kept as written, tag included
          keptLine = memory.split("\n").find((line) => line.includes("Written during the run"))!;
          await memoryTool(threadId, "proj_personal", { action: "replace", text: `## Facts\n${keptLine}\n\n## Lessons\n\n## Preferences\n` });
        }
      } else {
        await memoryTool(threadId, "proj_personal", { action: "replace", text: compacted });
      }
      return { matched: true as const, target: { kind: "status" as const, status: "idle" as const }, threadId, status: "idle" as const };
    });
    const memoryOf = async (threadId: string, projectId: string) =>
      (JSON.parse(String(await memoryTool(threadId, projectId, { action: "read" }))) as { memory: string }).memory;
    // The Dream thread is bound under the top coordinator, so a late Dream write must not land in its memory
    const chief = (await host.harness.behavior.callRpc("bot_create_unaffiliated", {
      name: "Chief",
      role: "Coordinator",
      avatar: { color: "#6d5efc", shape: "blob", expression: "curious", motion: "calm" },
    })) as BotRecordDto;
    await host.harness.behavior.callRpc("stage_compose_start", { botId: chief.id });
    const chiefThread = await host.bb.sdk.threads.spawn({
      projectId: personal.id,
      environment: { type: "host", workspace: { type: "personal" } },
      input: [{ type: "text", text: "Coordinate", mentions: [] }],
    });
    await host.harness.behavior.emitThreadEvent("thread.created", { thread: chiefThread });
    const spawnsBefore = spawnMock.mock.calls.length;
    const dreamRuns = () => spawnMock.mock.calls.length - spawnsBefore + sendMock.mock.calls.length;
    const lastPrompt = () => {
      const calls = [...spawnMock.mock.calls, ...sendMock.mock.calls] as unknown as Array<[{ input: Array<{ text: string }> }]>;
      return calls.at(-1)![0].input[0]!.text;
    };

    // Without a Dream provider and model nothing runs
    await memoryTool("thr_alpha_1", alpha.id, { action: "fact", text: "Stale entry" });
    await memoryTool("thr_alpha_1", alpha.id, { action: "append", text: "x".repeat(9700) });
    await memoryTool("thr_beta_1", beta.id, { action: "append", text: "w".repeat(9700) });
    expect(dreamRuns()).toBe(0);

    await host.harness.behavior.callRpc("dream_config_set", { enabled: false, providerId: "pi", model: "test", intervalMinutes: 60 });
    concurrentWrite = () => memoryTool("thr_alpha_1", alpha.id, { action: "fact", text: "Written during the run" });
    await memoryTool("thr_alpha_1", alpha.id, { action: "append", text: "y" });
    await vi.waitFor(async () => expect(await memoryOf("thr_alpha_1", alpha.id)).toMatch(/^## Facts\n- Written during the run/));
    expect(await memoryOf("thr_alpha_1", alpha.id)).toBe(`## Facts\n${keptLine}\n\n## Lessons\n\n## Preferences\n`);
    expect(dreamRuns()).toBe(1);
    // What the bot wrote during the run is backed up along with what the agent forgot
    const backupDir = join(rootDir, "compaction-backups", `projbot_${projectBotHash("/work/alpha")}`);
    const backups = readdirSync(backupDir).map((file) => readFileSync(join(backupDir, file), "utf8"));
    expect(backups.some((memory) => memory.includes("Written during the run") && memory.includes("Stale entry"))).toBe(true);
    // The replace after the rejected one counts, so the run succeeds
    // Compaction only condenses: no conversation goes to the Dream agent
    expect(lastPrompt()).not.toContain("conversation-preview");
    // and leaves the regular Dream period where it was
    const dreamState = async (botId: string) =>
      ((await host.harness.behavior.callRpc("sidebar_state", null)) as {
        dreamStates: Array<{ botId: string; lastDreamAt: number | null; lastDreamError: string | null }>;
      }).dreamStates.find((d) => d.botId === botId);
    await vi.waitFor(async () => expect(await dreamState(`projbot_${projectBotHash("/work/alpha")}`)).toMatchObject({ lastDreamAt: null, lastDreamError: null }));
    // A Dream turn that outlives its run can no longer write
    const { dreamThreadId } = (await host.harness.behavior.callRpc("sidebar_state", null)) as { dreamThreadId: string };
    const chiefMemory = await memoryOf(chiefThread.id, personal.id);
    await expect(memoryTool(dreamThreadId, "proj_personal", { action: "replace", text: compacted })).rejects.toThrow();
    expect(await memoryOf(chiefThread.id, personal.id)).toBe(chiefMemory);
    concurrentWrite = null;
    // Once the user archives that Dream thread, it no longer resolves to Chief either
    threads.set(dreamThreadId, makeThreadResponse({ id: dreamThreadId, projectId: personal.id, archivedAt: 1 }));

    // Within the cooldown a second near-full write queues nothing
    await memoryTool("thr_alpha_1", alpha.id, { action: "append", text: "z".repeat(9700) });
    expect(dreamRuns()).toBe(1);

    // A write rejected as over the limit also queues one
    await expect(memoryTool("thr_beta_1", beta.id, { action: "append", text: "w".repeat(2400) })).rejects.toThrow();
    await vi.waitFor(async () => expect(await memoryOf("thr_beta_1", beta.id)).toBe(compacted));
    expect(dreamRuns()).toBe(2);
    const { threadBindings } = (await host.harness.behavior.callRpc("sidebar_state", null)) as { threadBindings: Array<{ threadId: string }> };
    expect(threadBindings.map((b) => b.threadId)).not.toContain(dreamThreadId);

    // A run that leaves memory near full is recorded as a Dream error
    waitMock.mockImplementation(async ({ threadId }: { threadId: string }) => ({
      matched: true as const,
      target: { kind: "status" as const, status: "idle" as const },
      threadId,
      status: "idle" as const,
    }));
    // One oversized write to small memory compacts nothing
    const before = dreamRuns();
    await expect(memoryTool(chiefThread.id, personal.id, { action: "append", text: "u".repeat(11990) })).rejects.toThrow();
    expect(dreamRuns()).toBe(before);
    await memoryTool(chiefThread.id, personal.id, { action: "append", text: "v".repeat(9700) });
    await vi.waitFor(async () => expect((await dreamState(chief.id))?.lastDreamError).toBeTruthy());
    expect((await memoryOf(chiefThread.id, personal.id)).length).toBeGreaterThanOrEqual(COMPACT_TRIGGER_CHARS);
    expect(dreamRuns()).toBe(before + 1);
    // The prompt shows the memory as of the triggering write
    expect(lastPrompt()).toContain("v".repeat(9700));

    // After the cooldown, a compaction that works clears the earlier error
    waitMock.mockImplementation(async ({ threadId }: { threadId: string }) => {
      await memoryTool(threadId, "proj_personal", { action: "replace", text: compacted });
      return { matched: true as const, target: { kind: "status" as const, status: "idle" as const }, threadId, status: "idle" as const };
    });
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * 60 * 60_000 });
    try {
      await memoryTool(chiefThread.id, personal.id, { action: "append", text: "t" });
      await vi.waitFor(async () => expect((await dreamState(chief.id))?.lastDreamError).toBeNull());
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps conversations unprocessed when the Dream replace was rejected as stale", async () => {
    const { alpha, threads, outlines, host, waitMock } = await setup();
    const alphaBotId = `projbot_${projectBotHash("/work/alpha")}`;
    threads.set("thr_alpha_1", makeThreadResponse({ id: "thr_alpha_1", projectId: alpha.id, status: "idle", updatedAt: Date.now() }));
    outlines.set("thr_alpha_1", { maxSeq: 2, items: [{ id: "m1", role: "user", preview: "Use uv.", attachmentSummary: null }] });
    await host.harness.behavior.callRpc("dream_config_set", { enabled: true, providerId: "pi", model: "test", intervalMinutes: 60 });
    const memoryTool = (threadId: string, projectId: string, input: Record<string, unknown>) =>
      host.harness.behavior.callAgentTool("update_memory_state", input, { threadId, projectId });
    waitMock.mockImplementationOnce(async ({ threadId }: { threadId: string }) => {
      await memoryTool("thr_alpha_1", alpha.id, { action: "fact", text: "Written during the run" });
      // The agent gives up after its replace is rejected
      await memoryTool(threadId, "proj_personal", { action: "replace", text: "## Facts\n- Use uv\n\n## Lessons\n\n## Preferences\n" }).catch(() => null);
      return { matched: true as const, target: { kind: "status" as const, status: "idle" as const }, threadId, status: "idle" as const };
    });
    const run = async () =>
      (await host.harness.behavior.callRpc("dream_run_now", { kind: "project", botId: alphaBotId, projectId: alpha.id, force: false })) as {
        status: string;
        processedConversations: number;
      };
    expect((await run()).status).toBe("error");
    expect(await run()).toMatchObject({ status: "completed", processedConversations: 1 });
  });

  it("stops and retires a Dream thread whose turn outlives its wait", async () => {
    const { alpha, threads, host, waitMock, spawnMock, archiveMock } = await setup();
    threads.set("thr_alpha_1", makeThreadResponse({ id: "thr_alpha_1", projectId: alpha.id }));
    const stopMock = vi.fn(async () => ({ ok: true }));
    host.harness.sdk.stub("threads.stop", stopMock as never);
    await host.harness.behavior.callRpc("dream_config_set", { enabled: false, providerId: "pi", model: "test", intervalMinutes: 60 });
    // The wait fails while the Dream turn is still running
    waitMock.mockImplementationOnce(async ({ threadId }: { threadId: string }) => {
      threads.set(threadId, makeThreadResponse({ id: threadId, projectId: "proj_personal", status: "active" }));
      throw new Error("wait timed out");
    });
    const runNow = async () =>
      (await host.harness.behavior.callRpc("dream_run_now", {
        kind: "project",
        botId: `projbot_${projectBotHash("/work/alpha")}`,
        projectId: alpha.id,
        force: true,
      })) as { status: string };
    const result = await runNow();
    const timedOut = (await spawnMock.mock.results.at(-1)!.value).id;
    expect(result.status).toBe("error");
    expect(stopMock).toHaveBeenCalledWith({ threadId: timedOut });
    expect(archiveMock).toHaveBeenCalledWith({ threadId: timedOut });
    // Its late calls belong to no bot, it keeps only the refused memory tool, and the next run gets a fresh Dream thread
    const retiredCfg = await host.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ thread: { id: timedOut }, project: { id: "proj_personal", kind: "personal", name: "Personal" } }),
    );
    expect(retiredCfg.tools.map((t) => t.name)).toEqual(["update_memory_state"]);
    await expect(
      host.harness.behavior.callAgentTool("update_memory_state", { action: "read" }, { threadId: timedOut, projectId: "proj_personal" }),
    ).rejects.toThrow();
    const state = (await host.harness.behavior.callRpc("sidebar_state", null)) as { dreamThreadId: string | null; threadBindings: Array<{ threadId: string }> };
    expect(state.dreamThreadId).toBeNull();
    expect(state.threadBindings.map((b) => b.threadId)).not.toContain(timedOut);

    // A wait error on an idle thread keeps the Dream thread
    waitMock.mockRejectedValueOnce(new Error("transient"));
    expect((await runNow()).status).toBe("error");
    expect(archiveMock).toHaveBeenCalledTimes(1);
    const kept = ((await host.harness.behavior.callRpc("sidebar_state", null)) as { dreamThreadId: string | null }).dreamThreadId!;
    expect(kept).not.toBeNull();

    // A Dream thread whose last turn failed is reused; one that is busy when the next run starts is retired
    threads.set(kept, makeThreadResponse({ id: kept, projectId: "proj_personal", status: "error" }));
    await runNow();
    expect(archiveMock).toHaveBeenCalledTimes(1);
    threads.set(kept, makeThreadResponse({ id: kept, projectId: "proj_personal", status: "active" }));
    const spawns = spawnMock.mock.calls.length;
    await runNow();
    expect(spawnMock.mock.calls.length).toBe(spawns + 1);
    expect(archiveMock).toHaveBeenCalledWith({ threadId: kept });

    // A message to an unbound Dream thread never takes the coordinator compose target the user staged
    const current = ((await host.harness.behavior.callRpc("sidebar_state", null)) as { dreamThreadId: string }).dreamThreadId;
    const chief = (await host.harness.behavior.callRpc("bot_create_unaffiliated", {
      name: "Chief",
      role: "Coordinator",
      avatar: { color: "#6d5efc", shape: "blob", expression: "curious", motion: "calm" },
    })) as BotRecordDto;
    await host.harness.behavior.callRpc("stage_compose_start", { botId: chief.id });
    await host.harness.registrations.hooks["message.dispatch"]!(
      makeMessageDispatchHookContext({ thread: { id: current, projectId: "proj_personal" }, input: { blocks: [] } }),
    );
    const bindings = ((await host.harness.behavior.callRpc("sidebar_state", null)) as { threadBindings: Array<{ threadId: string }> }).threadBindings;
    expect(bindings.map((b) => b.threadId)).not.toContain(current);
  });

  it("inspect_bot and list_bots expose queued follow-up messages for coordinator context", async () => {
    const { alpha, personal, threads, outlines, queuedByThread, host } = await setup();
    threads.set("thr_alpha_busy", makeThreadResponse({ id: "thr_alpha_busy", projectId: alpha.id, status: "active" }));
    outlines.set("thr_alpha_busy", {
      maxSeq: 2,
      items: [{ id: "m1", role: "user", preview: "Implement feature X", attachmentSummary: null }],
    });
    queuedByThread.set("thr_alpha_busy", [
      {
        id: "q_1",
        threadId: "thr_alpha_busy",
        state: "waiting",
        initiator: "user",
        senderThreadId: null,
        sendAt: null,
        createdAt: 100,
        updatedAt: 100,
        waitingOn: { kind: "thread-busy" },
        content: [{ type: "text", text: "Also add unit tests after feature X", mentions: [] }],
      },
    ]);

    const listRes = JSON.parse(
      String(await host.harness.behavior.callAgentTool("list_bots", {}, { threadId: "thr_coord", projectId: personal.id })),
    ) as { bots: Array<{ name: string; queuedFollowUpsCount: number }> };
    expect(listRes.bots.find((b) => b.name === "Alpha App")?.queuedFollowUpsCount).toBe(1);

    const inspectRes = JSON.parse(
      String(
        await host.harness.behavior.callAgentTool(
          "inspect_bot",
          { target: "Alpha App" },
          { threadId: "thr_coord", projectId: personal.id },
        ),
      ),
    ) as {
      totalQueuedFollowUps: number;
      threads: Array<{ threadId: string; queuedFollowUps: Array<{ text: string; state: string }> }>;
    };
    expect(inspectRes.totalQueuedFollowUps).toBe(1);
    expect(inspectRes.threads[0]!.queuedFollowUps[0]!.text).toBe("Also add unit tests after feature X");
    expect(inspectRes.threads[0]!.queuedFollowUps[0]!.state).toBe("waiting");

    // Each thread's next-turn model as configured now, not as the last turn ran; a failed read says so
    const nextTurnOf = async () =>
      (
        JSON.parse(String(await host.harness.behavior.callAgentTool("inspect_bot", { target: "Alpha App" }, { threadId: "thr_coord", projectId: personal.id }))) as {
          threads: Array<{ nextTurn: unknown }>;
        }
      ).threads[0]!.nextTurn;
    host.harness.sdk.stub("threads.defaultExecutionOptions", (async ({ threadId }: { threadId: string }) =>
      threadId === "thr_alpha_busy"
        ? { model: "claude-code/claude-sonnet-5-5", reasoningLevel: "high", permissionMode: "auto", serviceTier: "default", source: "client/turn/start" }
        : null) as never);
    expect(await nextTurnOf()).toEqual({ model: "claude-code/claude-sonnet-5-5", reasoningLevel: "high", permissionMode: "auto", source: "client/turn/start" });
    host.harness.sdk.stub("threads.defaultExecutionOptions", (async () => {
      throw new Error("host unavailable");
    }) as never);
    expect(await nextTurnOf()).toEqual({ error: "host unavailable" });
    host.harness.sdk.stub("threads.defaultExecutionOptions", (() => {
      throw new TypeError("defaultExecutionOptions is not a function");
    }) as never);
    expect(await nextTurnOf()).toEqual({ error: "defaultExecutionOptions is not a function" });
  });

  async function setupCoordinatorThread(ctx: Awaited<ReturnType<typeof setup>>) {
    const chief = (await ctx.host.harness.behavior.callRpc("bot_create_unaffiliated", {
      name: "Chief",
      role: "Coordinator",
      avatar: { color: "#6d5efc", shape: "blob", expression: "curious", motion: "calm" },
    })) as BotRecordDto;
    await ctx.host.harness.behavior.callRpc("stage_compose_start", { botId: chief.id });
    const chiefThread = await ctx.host.bb.sdk.threads.spawn({
      projectId: ctx.personal.id,
      environment: { type: "host", workspace: { type: "personal" } },
      input: [{ type: "text", text: "Coordinate", mentions: [] }],
    });
    await ctx.host.harness.behavior.emitThreadEvent("thread.created", { thread: chiefThread });
    const inspect = async (target: string) =>
      (
        JSON.parse(
          String(await ctx.host.harness.behavior.callAgentTool("inspect_bot", { target }, { threadId: chiefThread.id, projectId: ctx.personal.id })),
        ) as { threads: Array<{ threadId: string }> }
      ).threads.map((t) => t.threadId);
    const tell = (to: string) =>
      ctx.host.harness.behavior.callAgentTool("message", { to, text: "Status?" }, { threadId: chiefThread.id, projectId: ctx.personal.id });
    return { chief, chiefThread, inspect, tell };
  }

  it("holds every message, with one logged error, while its state file cannot be read", async () => {
    const ctx = await setup();
    const { host, rootDir, personal, spawnMock, threads } = ctx;
    const { chiefThread } = await setupCoordinatorThread(ctx);
    const scout = (await host.harness.behavior.callRpc("bot_create_unaffiliated", {
      name: "Scout",
      role: "Coordinator",
      avatar: { color: "#6d5efc", shape: "blob", expression: "curious", motion: "calm" },
    })) as BotRecordDto;
    await host.harness.behavior.callRpc("stage_compose_start", { botId: scout.id });
    const statePath = join(rootDir, ".state.json");
    const state = readFileSync(statePath, "utf8");
    writeFileSync(statePath, "{");
    const dispatch = () =>
      host.harness.registrations.hooks["message.dispatch"]!(
        makeMessageDispatchHookContext({ thread: { id: chiefThread.id, projectId: personal.id }, input: { blocks: [] } }),
      );
    const before = Date.now();
    expect(await dispatch()).toMatchObject({ action: "wait", sendAt: expect.any(Number) });
    expect(((await dispatch()) as { sendAt: number }).sendAt).toBeGreaterThan(before);
    expect(host.harness.inspection.logEntries.filter((entry) => entry.level === "error")).toHaveLength(1);
    expect(readFileSync(statePath, "utf8")).toBe("{");

    // No coordinator thread is started that could not be bound
    const spawns = spawnMock.mock.calls.length;
    await expect(
      host.harness.behavior.callRpc("conversation_create", {
        kind: "unaffiliated",
        botId: scout.id,
        request: {
          projectId: personal.id,
          providerId: "pi",
          model: "test",
          reasoningLevel: "high",
          permissionMode: "accept-edits",
          executionInputSources: {},
          environment: { type: "host", hostId: "host_1", workspace: { type: "personal" } },
          input: [{ type: "text", text: "Hi", mentions: [] }],
        },
      }),
    ).rejects.toThrow();
    expect(spawnMock.mock.calls.length).toBe(spawns);

    // Nor a project bot's thread
    await expect(
      host.harness.behavior.callRpc("conversation_create", {
        kind: "project",
        botId: projectBotIdForPath("/work/alpha"),
        request: {
          projectId: ctx.alpha.id,
          providerId: "pi",
          model: "test",
          reasoningLevel: "high",
          permissionMode: "accept-edits",
          executionInputSources: {},
          environment: { type: "project-default" },
          input: [{ type: "text", text: "Hi", mentions: [] }],
        },
      }),
    ).rejects.toThrow();
    expect(spawnMock.mock.calls.length).toBe(spawns);

    // A thread in another project that fails meanwhile leaves the coordinator staged for this one
    const other = await host.bb.sdk.threads.spawn({ projectId: ctx.alpha.id, environment: { type: "project-default" }, input: [{ type: "text", text: "Hi", mentions: [] }] });
    expect((await host.harness.behavior.emitThreadEvent("thread.created", { thread: other })).errors).not.toEqual([]);
    writeFileSync(statePath, state);
    const first = await host.bb.sdk.threads.spawn({
      projectId: personal.id,
      environment: { type: "host", workspace: { type: "personal" } },
      input: [{ type: "text", text: "Hi", mentions: [] }],
    });
    await host.harness.behavior.emitThreadEvent("thread.created", { thread: first });
    const bindings = async () =>
      ((await host.harness.behavior.callRpc("sidebar_state", null)) as { threadBindings: Array<{ threadId: string; botId: string }> }).threadBindings;
    expect(await bindings()).toContainEqual({ threadId: first.id, botId: scout.id });

    // A thread created meanwhile cannot take the coordinator the user staged, and no later thread gets it;
    // a linked thread that fails first does not hold it either
    await host.harness.behavior.callRpc("stage_compose_start", { botId: scout.id });
    writeFileSync(statePath, "{");
    threads.set("thr_forked", makeThreadResponse({ id: "thr_forked", projectId: personal.id, parentThreadId: chiefThread.id }));
    expect((await host.harness.behavior.emitThreadEvent("thread.created", { thread: threads.get("thr_forked")! })).errors).not.toEqual([]);
    const root = await host.bb.sdk.threads.spawn({
      projectId: personal.id,
      environment: { type: "host", workspace: { type: "personal" } },
      input: [{ type: "text", text: "Hi", mentions: [] }],
    });
    expect((await host.harness.behavior.emitThreadEvent("thread.created", { thread: root })).errors).not.toEqual([]);
    writeFileSync(statePath, state);
    const later = await host.bb.sdk.threads.spawn({
      projectId: personal.id,
      environment: { type: "host", workspace: { type: "personal" } },
      input: [{ type: "text", text: "Hi", mentions: [] }],
    });
    await host.harness.behavior.emitThreadEvent("thread.created", { thread: later });
    expect((await bindings()).find((b) => b.threadId === later.id)).toBeUndefined();
    // Its held message, once sent, takes it
    await host.harness.registrations.hooks["message.dispatch"]!(
      makeMessageDispatchHookContext({ thread: { id: root.id, projectId: personal.id }, input: { blocks: [] } }),
    );
    expect(await bindings()).toContainEqual({ threadId: root.id, botId: scout.id });
  });

  it("starts no Dream run for a bot whose file it cannot rewrite", async () => {
    const { rootDir, alpha, threads, host, spawnMock } = await setup();
    await host.harness.behavior.callRpc("dream_config_set", { enabled: false, providerId: "pi", model: "test", intervalMinutes: 60 });
    threads.set("thr_alpha_1", makeThreadResponse({ id: "thr_alpha_1", projectId: alpha.id }));
    await host.harness.behavior.emitThreadEvent("thread.created", { thread: threads.get("thr_alpha_1")! });
    const file = join(rootDir, `${projectBotHash("/work/alpha")}.md`);
    writeFileSync(file, readFileSync(file, "utf8").replace(/^soul: .*$/m, "soul: |\n  Line one."));
    const spawns = spawnMock.mock.calls.length;
    const result = (await host.harness.behavior.callRpc("dream_run_now", {
      kind: "project",
      botId: projectBotIdForPath("/work/alpha"),
      projectId: alpha.id,
      force: true,
    })) as { status: string };
    expect(result.status).toBe("error");
    expect(spawnMock.mock.calls.length).toBe(spawns);
  });

  it("a message waits when its thread's owner cannot be read, instead of starting under the project bot", async () => {
    const ctx = await setup();
    const { host, threads, listThreads, personal } = ctx;
    const { chief, chiefThread } = await setupCoordinatorThread(ctx);
    threads.set("thr_child", makeThreadResponse({ id: "thr_child", projectId: personal.id, parentThreadId: chiefThread.id }));
    const dispatch = () =>
      host.harness.registrations.hooks["message.dispatch"]!(
        makeMessageDispatchHookContext({ thread: { id: "thr_child", projectId: personal.id }, input: { blocks: [] } }),
      );
    const ownerOf = async (threadId: string) =>
      ((await host.harness.behavior.callRpc("sidebar_state", null)) as { threadBindings: Array<{ threadId: string; botId: string }> }).threadBindings.find(
        (b) => b.threadId === threadId,
      )?.botId;

    const unavailable = async () => {
      throw new Error("host unavailable");
    };
    host.harness.sdk.stub("threads.list", unavailable as never);
    host.harness.sdk.stub("threads.get", unavailable as never);
    expect(await dispatch()).toMatchObject({ action: "wait" });
    expect(await ownerOf("thr_child")).toBeUndefined();

    // thread.created cannot read it either: it leaves the owner to the first dispatch instead of failing,
    // and leaves the coordinator the user staged to the thread they compose
    const scout = (await host.harness.behavior.callRpc("bot_create_unaffiliated", {
      name: "Scout",
      role: "Coordinator",
      avatar: { color: "#6d5efc", shape: "blob", expression: "curious", motion: "calm" },
    })) as BotRecordDto;
    await host.harness.behavior.callRpc("stage_compose_start", { botId: scout.id });
    const created = await host.harness.behavior.emitThreadEvent("thread.created", { thread: threads.get("thr_child")! });
    expect(created.errors).toEqual([]);
    expect(await ownerOf("thr_child")).toBeUndefined();
    // nor hands a thread to its project's bot
    threads.set("thr_alpha_child", makeThreadResponse({ id: "thr_alpha_child", projectId: ctx.alpha.id, parentThreadId: chiefThread.id }));
    await host.harness.behavior.emitThreadEvent("thread.created", { thread: threads.get("thr_alpha_child")! });
    const used = ((await host.harness.behavior.callRpc("sidebar_state", null)) as { lastUsedAt: Array<{ botId: string }> }).lastUsedAt;
    expect(used.map((u) => u.botId)).not.toContain(`projbot_${projectBotHash("/work/alpha")}`);
    // A composed root inherits nothing, so it is the staged coordinator's, read or not
    threads.set("thr_composed", makeThreadResponse({ id: "thr_composed", projectId: personal.id }));
    await host.harness.behavior.emitThreadEvent("thread.created", { thread: threads.get("thr_composed")! });
    expect(await ownerOf("thr_composed")).toBe(scout.id);

    // A live thread takes one listing per step: none of archived threads
    const lists: Array<{ archived?: boolean }> = [];
    host.harness.sdk.stub("threads.list", (async (args: Parameters<typeof listThreads>[0]) => {
      lists.push(args ?? {});
      return listThreads(args);
    }) as never);
    expect(await dispatch()).toEqual({ action: "proceed" });
    expect(await ownerOf("thr_child")).toBe(chief.id);
    expect(lists.filter((args) => args.archived)).toEqual([]);

    // A side chat no walk has stored yet is configured as its source's coordinator
    const sideChat = await host.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: "thr_side", sourceThreadId: chiefThread.id },
        project: { id: personal.id, kind: "personal", name: personal.name },
      }),
    );
    expect(sideChat.tools.map((t) => t.name)).toContain("update_memory_state");
  });

  it("finds a bot's threads past the first page of the thread list", async () => {
    const ctx = await setup();
    const { alpha, beta, threads, sendMock, spawnMock } = ctx;
    const alphaBotId = `projbot_${projectBotHash("/work/alpha")}`;
    for (let i = 0; i < 600; i++) threads.set(`thr_fill_${i}`, makeThreadResponse({ id: `thr_fill_${i}`, projectId: beta.id }));
    threads.set("thr_alpha_main", makeThreadResponse({ id: "thr_alpha_main", projectId: alpha.id }));
    const { chief, chiefThread, inspect, tell } = await setupCoordinatorThread(ctx);
    const spawnsBefore = spawnMock.mock.calls.length;

    await tell(alphaBotId);
    expect(sendMock).toHaveBeenLastCalledWith(expect.objectContaining({ threadId: "thr_alpha_main" }));
    expect(spawnMock).toHaveBeenCalledTimes(spawnsBefore);
    expect(await inspect(chief.id)).toEqual([chiefThread.id]);
    expect(await inspect(alphaBotId)).toEqual(["thr_alpha_main"]);
  });

  it("a thread whose parent belongs to a coordinator is the coordinator's in list, inspect and routing", async () => {
    const ctx = await setup();
    const { alpha, threads, sendMock } = ctx;
    const alphaBotId = `projbot_${projectBotHash("/work/alpha")}`;
    threads.set("thr_alpha_main", makeThreadResponse({ id: "thr_alpha_main", projectId: alpha.id, updatedAt: 1 }));
    const { chief, chiefThread, inspect, tell } = await setupCoordinatorThread(ctx);
    // A child of the coordinator's thread the plugin never saw created, so no binding was stored for it
    threads.set("thr_child", makeThreadResponse({ id: "thr_child", projectId: alpha.id, parentThreadId: chiefThread.id, updatedAt: 2 }));

    const signals = ctx.host.harness.inspection.realtimeSignals.length;
    expect(await inspect(alphaBotId)).toEqual(["thr_alpha_main"]);
    expect(ctx.host.harness.inspection.realtimeSignals.length).toBeGreaterThan(signals);
    expect((await inspect(chief.id)).sort()).toEqual([chiefThread.id, "thr_child"].sort());
    // Stored as a binding and published, so the sidebar and agent configuration agree with the listing
    const { threadBindings } = (await ctx.host.harness.behavior.callRpc("sidebar_state", null)) as {
      threadBindings: Array<{ threadId: string; botId: string }>;
    };
    expect(threadBindings).toContainEqual({ threadId: "thr_child", botId: chief.id });
    await tell(alphaBotId);
    expect(sendMock).toHaveBeenLastCalledWith(expect.objectContaining({ threadId: "thr_alpha_main" }));

    // A deleted parent ends the walk in a single-thread lookup too, as in listings
    threads.set("thr_deleted", makeThreadResponse({ id: "thr_deleted", projectId: alpha.id, parentThreadId: chiefThread.id, deletedAt: 1 }));
    threads.set("thr_orphan", makeThreadResponse({ id: "thr_orphan", projectId: alpha.id, parentThreadId: "thr_deleted" }));
    expect(await ctx.host.harness.behavior.callRpc("conversation_viewed", { threadId: "thr_orphan" })).toMatchObject({ botId: alphaBotId });
  });

  it("refuses to list or route while a thread's owner cannot be read", async () => {
    const ctx = await setup();
    const { alpha, threads, sendMock, spawnMock } = ctx;
    const alphaBotId = `projbot_${projectBotHash("/work/alpha")}`;
    threads.set("thr_alpha_main", makeThreadResponse({ id: "thr_alpha_main", projectId: alpha.id, updatedAt: 1 }));
    const { chiefThread } = await setupCoordinatorThread(ctx);
    // Owned by the coordinator through an archived parent that only a read by id reaches
    threads.set("thr_mid", makeThreadResponse({ id: "thr_mid", projectId: alpha.id, parentThreadId: chiefThread.id, archivedAt: 1 }));
    threads.set("thr_child", makeThreadResponse({ id: "thr_child", projectId: alpha.id, parentThreadId: "thr_mid", updatedAt: 2 }));
    ctx.host.harness.sdk.stub("threads.list", (async (args: { threadIds?: string[] }) => {
      if (args?.threadIds) throw new Error("thread list unavailable");
      return ctx.listThreads(args);
    }) as never);

    // Neither into the coordinator's child (the project bot's newest thread) nor into a new thread
    const asChief = { threadId: chiefThread.id, projectId: ctx.personal.id };
    const call = (tool: string, input: Record<string, unknown>) => ctx.host.harness.behavior.callAgentTool(tool, input, asChief);
    await expect(call("inspect_bot", { target: alphaBotId })).rejects.toThrow("thread list unavailable");
    await expect(call("list_bots", {})).rejects.toThrow("thread list unavailable");
    expect(await call("message", { to: alphaBotId, text: "Status?" })).toMatchObject({ isError: true });
    expect(sendMock).not.toHaveBeenCalled();
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it("supports thread reordering and Special threads with skill injection and name routing", async () => {
    const { alpha, beta, threads, host, sendMock } = await setup();
    const alphaBotId = `projbot_${projectBotHash("/work/alpha")}`;
    threads.set("thr_lander", makeThreadResponse({ id: "thr_lander", projectId: alpha.id }));
    threads.set("thr_worker", makeThreadResponse({ id: "thr_worker", projectId: alpha.id }));
    threads.set("thr_beta", makeThreadResponse({ id: "thr_beta", projectId: beta.id }));

    // Reorder threads for Alpha
    await host.harness.behavior.callRpc("thread_reorder", {
      botId: alphaBotId,
      threadIds: ["thr_worker", "thr_lander"],
    });

    // Promote thr_lander to a Special thread ("Lander")
    const special = (await host.harness.behavior.callRpc("special_thread_set", {
      threadId: "thr_lander",
      botId: alphaBotId,
      name: "Lander",
      icon: "merge",
      color: "#f59e0b",
      instruction: "Work in a git worktree and message Lander with your worktree directory when ready to merge.",
      rolePrompt: "You are the Lander responsible for merging worktrees into main and pushing.",
    })) as { threadId: string; name: string; icon: string };
    expect(special.name).toBe("Lander");

    // The live Lander session is told every role change: instructions reach a running session only when it restarts
    const landerFields = { threadId: "thr_lander", botId: alphaBotId, name: "Lander", icon: "merge", instruction: "Work in a git worktree and message Lander with your worktree directory when ready to merge." };
    const roleUpdates = () =>
      (sendMock.mock.calls as unknown as Array<[{ threadId: string; mode: string; input: unknown }]>)
        .map(([args]) => args)
        .filter((args) => args.threadId === "thr_lander");
    expect(roleUpdates()).toHaveLength(1);
    expect(roleUpdates()[0]).toMatchObject({ mode: "queue-if-active" });
    expect(JSON.stringify(roleUpdates()[0]!.input)).toContain("merging worktrees into main");
    await host.harness.behavior.callRpc("special_thread_set", {
      ...landerFields,
      icon: "shield",
      rolePrompt: "You are the Lander responsible for merging worktrees into main and pushing.",
    });
    expect(roleUpdates()).toHaveLength(1);
    await host.harness.behavior.callRpc("special_thread_set", { ...landerFields, rolePrompt: "You are the Lander; push without --subject." });
    expect(roleUpdates()).toHaveLength(2);
    expect(JSON.stringify(roleUpdates()[1]!.input)).toContain("push without --subject");
    await host.harness.behavior.callRpc("special_thread_set", { ...landerFields, rolePrompt: "" });
    expect(roleUpdates()).toHaveLength(3);
    expect(JSON.stringify(roleUpdates()[2]!.input)).not.toContain("push without --subject");
    // A failed notice is reported, not swallowed: the role is saved, so a retry would send nothing
    sendMock.mockRejectedValueOnce(new Error("host down"));
    const failed = await host.harness.behavior.callRpc("special_thread_set", { ...landerFields, rolePrompt: "Land first." }).then(
      () => "",
      (error: Error) => error.message,
    );
    expect(failed).toContain("could not tell thr_lander");
    // The sidebar's user gets no hint about an agent tool
    expect(failed).not.toContain("Tell it with message");
    await host.harness.behavior.callRpc("special_thread_set", {
      ...landerFields,
      color: "#f59e0b",
      rolePrompt: "You are the Lander responsible for merging worktrees into main and pushing.",
    });
    const updatesBeforeRename = roleUpdates().length;
    // A rename reaches the live session too: other threads now address it by the new name
    await host.harness.behavior.callRpc("special_thread_set", { ...landerFields, name: "Merger", color: "#f59e0b", rolePrompt: "You are the Lander responsible for merging worktrees into main and pushing." });
    expect(roleUpdates()).toHaveLength(updatesBeforeRename + 1);
    expect(JSON.stringify(roleUpdates().at(-1)!.input)).toContain('to: \\"Merger\\"');
    expect(JSON.stringify(roleUpdates().at(-1)!.input)).not.toContain("merging worktrees");
    await host.harness.behavior.callRpc("special_thread_set", { ...landerFields, color: "#f59e0b", rolePrompt: "You are the Lander responsible for merging worktrees into main and pushing." });
    sendMock.mockClear();

    // sidebar_state reflects special thread and puts newly promoted special thread at top of threadOrder
    const state = (await host.harness.behavior.callRpc("sidebar_state", null)) as {
      threadOrder: Array<{ botId: string; threadIds: string[] }>;
      specialThreads: Array<{ threadId: string; name: string }>;
    };
    expect(state.specialThreads).toHaveLength(1);
    expect(state.specialThreads[0]!.threadId).toBe("thr_lander");
    expect(state.threadOrder.find((o) => o.botId === alphaBotId)?.threadIds).toEqual(["thr_lander", "thr_worker"]);

    // Sibling thread in Alpha receives Lander's standing skill instruction
    const workerCfg = await host.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: "thr_worker" },
        project: { id: alpha.id, kind: "standard", name: alpha.name },
      }),
    );
    expect(workerCfg.instructions).toContain("Special Threads for Alpha App (Standing Skills)");
    expect(workerCfg.instructions).toContain("Work in a git worktree and message Lander");
    expect(workerCfg.instructions).toContain('to: "thr_lander"');

    // Lander itself receives its Special Thread Role prompt
    const landerCfg = await host.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: "thr_lander" },
        project: { id: alpha.id, kind: "standard", name: alpha.name },
      }),
    );
    expect(landerCfg.instructions).toContain("Special Thread Role: Lander");
    expect(landerCfg.instructions).toContain("merging worktrees into main");

    // Beta's threads do NOT receive Alpha's Lander instruction
    const betaCfg = await host.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: "thr_beta" },
        project: { id: beta.id, kind: "standard", name: beta.name },
      }),
    );
    expect(betaCfg.instructions).not.toContain("Special Threads for Alpha App");

    // Sibling thread can message Special thread by name ("Lander")
    const delivered = JSON.parse(
      String(
        await host.harness.behavior.callAgentTool(
          "message",
          { to: "Lander", text: "Ready to merge: /tmp/wt-feature-x" },
          { threadId: "thr_worker", projectId: alpha.id },
        ),
      ),
    ) as { specialThread: string; threadId: string; delivered: boolean };
    expect(delivered.delivered).toBe(true);
    expect(delivered.specialThread).toBe("Lander");
    expect(delivered.threadId).toBe("thr_lander");
    expect(sendMock).toHaveBeenCalledTimes(1);

    // Demoting removes the injected instruction, and the live Lander session is told its role ended
    await host.harness.behavior.callRpc("special_thread_remove", { threadId: "thr_lander" });
    expect(sendMock).toHaveBeenCalledTimes(2);
    expect(sendMock.mock.calls.at(-1)).toEqual([expect.objectContaining({ threadId: "thr_lander", mode: "queue-if-active" })]);
    expect(JSON.stringify(sendMock.mock.calls.at(-1))).toContain("no longer the **Lander** Special thread");
    const workerAfter = await host.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: "thr_worker" },
        project: { id: alpha.id, kind: "standard", name: alpha.name },
      }),
    );
    expect(workerAfter.instructions).not.toContain("Work in a git worktree and message Lander");

    // Rejects promoting a thread that belongs to a different bot
    await expect(
      host.harness.behavior.callRpc("special_thread_set", {
        threadId: "thr_beta",
        botId: alphaBotId,
        name: "Sneaky",
        icon: "shield",
        instruction: "Should fail",
      }),
    ).rejects.toThrow(/belongs to bot/);

    // Rejects duplicate Special thread names on the same bot (case-insensitive)
    await host.harness.behavior.callRpc("special_thread_set", {
      threadId: "thr_lander",
      botId: alphaBotId,
      name: "Reviewer",
      icon: "shield",
      instruction: "Review changes",
    });
    await expect(
      host.harness.behavior.callRpc("special_thread_set", {
        threadId: "thr_worker",
        botId: alphaBotId,
        name: "reviewer",
        icon: "shield",
        instruction: "Duplicate",
      }),
    ).rejects.toThrow(/already exists/);

    // Ambiguous name routing: special thread with same name as a bot errors instead of silently shadowing
    await host.harness.behavior.callRpc("special_thread_set", {
      threadId: "thr_lander",
      botId: alphaBotId,
      name: "Beta Lib",
      icon: "shield",
      instruction: "Shadows Beta Lib bot name",
    });
    const ambiguous = await host.harness.behavior.callAgentTool(
      "message",
      { to: "Beta Lib", text: "Hello?" },
      { threadId: "thr_worker", projectId: alpha.id },
    );
    expect(JSON.stringify(ambiguous)).toContain("ambiguous");
  });

  it("routes message({ to: botId }) to a non-Special thread, spawning one when only Special threads exist", async () => {
    const { alpha, beta, threads, host, sendMock, spawnMock } = await setup();
    const alphaBotId = `projbot_${projectBotHash("/work/alpha")}`;
    threads.set("thr_main", makeThreadResponse({ id: "thr_main", projectId: alpha.id, updatedAt: 10 }));
    threads.set("thr_lander", makeThreadResponse({ id: "thr_lander", projectId: alpha.id, updatedAt: 20 }));
    threads.set("thr_beta", makeThreadResponse({ id: "thr_beta", projectId: beta.id }));
    await host.harness.behavior.callRpc("special_thread_set", {
      threadId: "thr_lander",
      botId: alphaBotId,
      name: "Lander",
      icon: "merge",
      instruction: "Message Lander to merge.",
    });
    // A running thread promoted without a role prompt still learns its Special name
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(sendMock.mock.calls[0])).toContain('You are now the **Lander** Special thread. This bot\'s other threads reach you with');
    sendMock.mockClear();
    // Lander is both the newest and the last-viewed thread of the bot
    await host.harness.behavior.callRpc("conversation_viewed", { threadId: "thr_lander" });

    const listed = JSON.parse(String(await host.harness.behavior.callAgentTool("list_bots", {}, { threadId: "thr_beta", projectId: beta.id }))) as {
      bots: Array<{ id: string; defaultThreadId: string | null }>;
    };
    expect(listed.bots.find((b) => b.id === alphaBotId)?.defaultThreadId).toBe("thr_main");

    const toBot = JSON.parse(
      String(await host.harness.behavior.callAgentTool("message", { to: alphaBotId, text: "Status?" }, { threadId: "thr_beta", projectId: beta.id })),
    ) as { threadId: string; spawned: boolean };
    expect(toBot).toMatchObject({ threadId: "thr_main", spawned: false });
    expect(sendMock).toHaveBeenCalledTimes(1);

    threads.set("thr_main", makeThreadResponse({ id: "thr_main", projectId: alpha.id, archivedAt: 30 }));
    const spawnedRes = JSON.parse(
      String(await host.harness.behavior.callAgentTool("message", { to: alphaBotId, text: "Status?" }, { threadId: "thr_beta", projectId: beta.id })),
    ) as { threadId: string; spawned: boolean };
    expect(spawnedRes.spawned).toBe(true);
    expect(spawnedRes.threadId).not.toBe("thr_lander");
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it("viewing or creating a Special thread keeps routing on the bot's last working thread", async () => {
    const { alpha, beta, threads, host, sendMock } = await setup();
    const alphaBotId = `projbot_${projectBotHash("/work/alpha")}`;
    threads.set("thr_work", makeThreadResponse({ id: "thr_work", projectId: alpha.id, updatedAt: 10 }));
    threads.set("thr_newer", makeThreadResponse({ id: "thr_newer", projectId: alpha.id, updatedAt: 30 }));
    threads.set("thr_lander", makeThreadResponse({ id: "thr_lander", projectId: alpha.id, updatedAt: 40 }));
    threads.set("thr_beta", makeThreadResponse({ id: "thr_beta", projectId: beta.id }));
    await host.harness.behavior.callRpc("special_thread_set", {
      threadId: "thr_lander",
      botId: alphaBotId,
      name: "Lander",
      icon: "merge",
      instruction: "Message Lander to merge.",
    });
    sendMock.mockClear();
    const toAlpha = async () =>
      (JSON.parse(
        String(await host.harness.behavior.callAgentTool("message", { to: alphaBotId, text: "Status?" }, { threadId: "thr_beta", projectId: beta.id })),
      ) as { threadId: string }).threadId;

    await host.harness.behavior.callRpc("conversation_viewed", { threadId: "thr_work" });
    await host.harness.behavior.callRpc("conversation_viewed", { threadId: "thr_lander" });
    expect(await toAlpha()).toBe("thr_work");

    const created = (await host.harness.behavior.callRpc("special_thread_create", {
      botId: alphaBotId,
      name: "Reviewer",
      icon: "shield",
      instruction: "Message Reviewer before landing.",
    })) as { threadId: string };
    expect(await toAlpha()).toBe("thr_work");
    expect(sendMock).toHaveBeenCalledTimes(2);

    // The sidebar still reopens the Special thread the user last viewed
    const state = (await host.harness.behavior.callRpc("sidebar_state", null)) as { lastViewed: Array<{ botId: string; threadId: string }> };
    expect(state.lastViewed.find((v) => v.botId === alphaBotId)?.threadId).toBe(created.threadId);

    // Demoting the Special thread the user is on makes it the routing thread
    await host.harness.behavior.callRpc("special_thread_remove", { threadId: created.threadId });
    expect(await toAlpha()).toBe(created.threadId);
  });

  it("forgets a deleted thread's runtime state on thread.deleted", async () => {
    const { alpha, threads, host } = await setup();
    const alphaBotId = `projbot_${projectBotHash("/work/alpha")}`;
    threads.set("thr_gone", makeThreadResponse({ id: "thr_gone", projectId: alpha.id }));
    threads.set("thr_kept", makeThreadResponse({ id: "thr_kept", projectId: alpha.id }));
    threads.set("thr_lander", makeThreadResponse({ id: "thr_lander", projectId: alpha.id }));
    await host.harness.behavior.callRpc("conversation_viewed", { threadId: "thr_gone" });
    await host.harness.behavior.callRpc("thread_settle_set", { threadId: "thr_gone", settled: true });
    await host.harness.behavior.callRpc("thread_reorder", { botId: alphaBotId, threadIds: ["thr_gone", "thr_kept"] });
    await host.harness.behavior.callRpc("special_thread_set", {
      threadId: "thr_lander",
      botId: alphaBotId,
      name: "Lander",
      icon: "merge",
      instruction: "Land.",
    });

    for (const threadId of ["thr_gone", "thr_lander"]) {
      const { errors } = await host.harness.behavior.emitThreadEvent("thread.deleted", { thread: threads.get(threadId)! });
      expect(errors).toEqual([]);
    }

    const state = (await host.harness.behavior.callRpc("sidebar_state", null)) as {
      lastViewed: Array<{ botId: string; threadId: string }>;
      settledThreads: Array<{ threadId: string }>;
      threadOrder: Array<{ botId: string; threadIds: string[] }>;
      specialThreads: unknown[];
    };
    expect(state.lastViewed.find((v) => v.botId === alphaBotId)).toBeUndefined();
    expect(state.settledThreads).toEqual([]);
    expect(state.threadOrder.find((o) => o.botId === alphaBotId)?.threadIds).toEqual(["thr_kept"]);
    expect(state.specialThreads).toEqual([]);
  });

  it("a coordinator's bot message makes the thread report back to it on later turns", async () => {
    const { rootDir, alpha, beta, personal, threads, host, sendMock } = await setup();
    const alphaBotId = `projbot_${projectBotHash("/work/alpha")}`;
    threads.set("thr_main", makeThreadResponse({ id: "thr_main", projectId: alpha.id }));
    threads.set("thr_side", makeThreadResponse({ id: "thr_side", projectId: alpha.id }));
    threads.set("thr_peer", makeThreadResponse({ id: "thr_peer", projectId: alpha.id }));
    threads.set("thr_beta", makeThreadResponse({ id: "thr_beta", projectId: beta.id }));
    host.harness.sdk.stub("threads.timeline", async () => ({ items: [] }) as never);
    await host.harness.behavior.callRpc("conversation_viewed", { threadId: "thr_main" });
    const chief = (await host.harness.behavior.callRpc("bot_create_unaffiliated", {
      name: "Chief",
      role: "Coordinator",
      avatar: { color: "#6d5efc", shape: "blob", expression: "curious", motion: "calm" },
    })) as BotRecordDto;
    await host.harness.behavior.callRpc("stage_compose_start", { botId: chief.id });
    const chiefThread = await host.bb.sdk.threads.spawn({
      projectId: personal.id,
      environment: { type: "host", workspace: { type: "personal" } },
      input: [{ type: "text", text: "Coordinate", mentions: [] }],
    });
    await host.harness.behavior.emitThreadEvent("thread.created", { thread: chiefThread });
    const reportLine = `message({ to: "${chiefThread.id}", text })`;
    const instructionsFor = async (threadId: string, project: { id: string; kind: "standard" | "personal"; name: string } = { id: alpha.id, kind: "standard", name: alpha.name }) =>
      (await host.harness.behavior.resolveAgentConfiguration(
        makePluginAgentConfigurationContext({ thread: { id: threadId }, project }),
      )).instructions ?? "";
    type SendArgs = { threadId: string; input: Array<{ text: string; visibility?: string }> };
    const lastSend = () => (sendMock.mock.calls.at(-1) as unknown as [SendArgs])[0];

    expect(await instructionsFor("thr_main")).not.toContain(reportLine);
    await host.harness.behavior.callAgentTool("message", { to: alphaBotId, text: "Ship v2." }, { threadId: chiefThread.id, projectId: personal.id });
    // The running session learns the rule from the assignment itself
    expect(lastSend().threadId).toBe("thr_main");
    expect(lastSend().input[1]).toMatchObject({ visibility: "agent-only" });
    expect(lastSend().input[1]!.text).toContain(reportLine);
    await host.harness.behavior.callAgentTool("message", { to: "thr_side", text: "Check CI." }, { threadId: chiefThread.id, projectId: personal.id });
    // A project bot's message is peer coordination, not an assignment
    await host.harness.behavior.callAgentTool("message", { to: "thr_peer", text: "FYI." }, { threadId: "thr_beta", projectId: beta.id });
    // Coordinators messaging each other do not assign work
    const scout = (await host.harness.behavior.callRpc("bot_create_unaffiliated", {
      name: "Scout",
      role: "Researcher",
      avatar: { color: "#6d5efc", shape: "blob", expression: "curious", motion: "calm" },
    })) as BotRecordDto;
    const toScout = JSON.parse(
      String(await host.harness.behavior.callAgentTool("message", { to: scout.id, text: "Research." }, { threadId: chiefThread.id, projectId: personal.id })),
    ) as { threadId: string };
    expect(await instructionsFor(toScout.threadId, { id: personal.id, kind: "personal", name: personal.name })).not.toContain(reportLine);
    expect(await instructionsFor("thr_main")).toContain(reportLine);
    expect(await instructionsFor("thr_side")).toContain(reportLine);
    expect(await instructionsFor("thr_peer")).not.toContain(reportLine);

    // The Inbox answer carries the line agent-only, since a live session keeps its old instructions
    const asked = JSON.parse(
      String(
        await host.harness.behavior.callAgentTool(
          "message",
          { text: "**Push?**", query: [{ text: "Push now?", kind: "confirm" }] },
          { threadId: "thr_main", projectId: alpha.id },
        ),
      ),
    ) as { id: number };
    await host.harness.behavior.callRpc("answer_message", { messageId: asked.id, text: "Yes" });
    expect(lastSend().threadId).toBe("thr_main");
    expect(lastSend().input[0]!.text).not.toContain(reportLine);
    expect(lastSend().input[1]).toMatchObject({ visibility: "agent-only" });
    expect(lastSend().input[1]!.text).toContain(reportLine);

    // Archiving the coordinator's thread ends its assignments
    const { errors } = await host.harness.behavior.emitThreadEvent("thread.archived", { thread: chiefThread });
    expect(errors).toEqual([]);
    expect(await instructionsFor("thr_main")).not.toContain(reportLine);
    expect(await instructionsFor("thr_side")).not.toContain(reportLine);

    // Deleting the coordinator bot drops its assignments from the state file
    await host.harness.behavior.callAgentTool("message", { to: alphaBotId, text: "Ship v3." }, { threadId: chiefThread.id, projectId: personal.id });
    const assignments = () => (JSON.parse(readFileSync(join(rootDir, ".state.json"), "utf8")) as { assignedBy: object }).assignedBy;
    expect(assignments()).toEqual({ thr_main: chiefThread.id });
    // and its compaction backups
    const backups = join(rootDir, "compaction-backups", chief.id);
    mkdirSync(backups, { recursive: true });
    writeFileSync(join(backups, "memory.md"), "## Facts\n");
    await host.harness.behavior.callRpc("bot_delete_unaffiliated", { botId: chief.id });
    expect(assignments()).toEqual({});
    expect(existsSync(backups)).toBe(false);
  });

  it("dismiss_message lets an agent dismiss only Inbox questions its own thread asked", async () => {
    const { alpha, threads, host } = await setup();
    threads.set("thr_asker", makeThreadResponse({ id: "thr_asker", projectId: alpha.id }));
    threads.set("thr_other", makeThreadResponse({ id: "thr_other", projectId: alpha.id }));
    host.harness.sdk.stub("threads.timeline", async () => ({ items: [] }) as never);

    const cfg = await host.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: "thr_asker" },
        project: { id: alpha.id, kind: "standard", name: alpha.name },
      }),
    );
    expect(cfg.tools.map((tool) => tool.name)).toContain("dismiss_message");

    const asked = JSON.parse(
      String(
        await host.harness.behavior.callAgentTool(
          "message",
          { text: "**Ship it?**", query: [{ text: "Ship now?", kind: "confirm" }] },
          { threadId: "thr_asker", projectId: alpha.id },
        ),
      ),
    ) as { id: number; mode: string };
    expect(asked.mode).toBe("inbox");

    const foreign = await host.harness.behavior.callAgentTool(
      "dismiss_message",
      { messageId: asked.id },
      { threadId: "thr_other", projectId: alpha.id },
    );
    expect(JSON.stringify(foreign)).toContain("only its own thread can dismiss it");
    const stillOpen = (await host.harness.behavior.callRpc("get_message", { messageId: asked.id })) as {
      message: { state: string };
    };
    expect(stillOpen.message.state).toBe("open");

    const own = JSON.parse(
      String(
        await host.harness.behavior.callAgentTool(
          "dismiss_message",
          { messageId: asked.id },
          { threadId: "thr_asker", projectId: alpha.id },
        ),
      ),
    ) as { id: number; state: string };
    expect(own).toEqual({ id: asked.id, state: "dismissed" });

    const again = await host.harness.behavior.callAgentTool(
      "dismiss_message",
      { messageId: asked.id },
      { threadId: "thr_asker", projectId: alpha.id },
    );
    expect(JSON.stringify(again)).toContain("no longer open");
  });

  it("a new Inbox card lists the thread's live open cards and dismisses the cards it supersedes", async () => {
    const { alpha, threads, host } = await setup();
    threads.set("thr_asker", makeThreadResponse({ id: "thr_asker", projectId: alpha.id }));
    threads.set("thr_other", makeThreadResponse({ id: "thr_other", projectId: alpha.id }));
    host.harness.sdk.stub("threads.timeline", async () => ({ items: [] }) as never);
    const ask = async (threadId: string, title: string, supersedes?: number[]) => {
      const result = await host.harness.behavior.callAgentTool(
        "message",
        { text: `**${title}**`, query: [{ text: `${title}?`, kind: "confirm" }], ...(supersedes ? { supersedes } : {}) },
        { threadId, projectId: alpha.id },
      );
      return typeof result === "string" ? (JSON.parse(result) as { id: number; openCards: Array<{ id: number }>; dismissed?: number[] }) : result;
    };
    const stateOf = async (messageId: number) =>
      ((await host.harness.behavior.callRpc("get_message", { messageId })) as { message: { state: string } }).message.state;

    const first = (await ask("thr_asker", "Push a")) as { id: number };
    const second = (await ask("thr_asker", "Push b")) as { id: number; openCards: Array<{ id: number }> };
    expect(second.openCards.map((card) => card.id)).toEqual([first.id, second.id]);
    const foreign = (await ask("thr_other", "Other")) as { id: number };

    // Superseding a card another thread asked refuses the whole call: no new card, nothing dismissed
    expect(JSON.stringify(await ask("thr_asker", "Push c", [first.id, foreign.id]))).toContain(`supersedes #${foreign.id}`);
    expect(await stateOf(first.id)).toBe("open");
    const listed = (await host.harness.behavior.callRpc("inbox_list", {})) as { open: Array<{ id: number }> };
    expect(listed.open).toHaveLength(3);

    const third = (await ask("thr_asker", "Push c", [first.id, second.id, first.id])) as { id: number; openCards: Array<{ id: number }>; dismissed: number[] };
    expect(third.dismissed).toEqual([first.id, second.id]);
    expect(third.openCards.map((card) => card.id)).toEqual([third.id]);
    expect([await stateOf(first.id), await stateOf(second.id), await stateOf(foreign.id)]).toEqual(["dismissed", "dismissed", "open"]);

    // supersedes belongs to a card: prose to the user cannot dismiss cards
    const prose = await host.harness.behavior.callAgentTool("message", { text: "FYI", supersedes: [third.id] }, { threadId: "thr_asker", projectId: alpha.id });
    expect(JSON.stringify(prose)).toContain("supersedes");
    expect(await stateOf(third.id)).toBe("open");
  });

  it("a bot message to a busy thread joins the sender's own queued message at the tail, else queues anew", async () => {
    const { alpha, threads, host, sendMock } = await setup();
    threads.set("thr_busy", makeThreadResponse({ id: "thr_busy", projectId: alpha.id }));
    threads.set("thr_sender", makeThreadResponse({ id: "thr_sender", projectId: alpha.id }));
    // Shaped like the host's row for a message queued behind a running turn (observed live on 952c2ec)
    const row = (id: string, senderThreadId: string | null, state = "waiting", editable = true, waitingOn: { kind: string } | null = { kind: "thread-busy" }) => ({
      id,
      threadId: "thr_busy",
      senderThreadId,
      state,
      editable,
      waitingOn,
      initiator: "agent",
      systemNotice: null as { kind: string } | null,
      payload: { kind: "inline" },
      updatedAt: 7,
      content: [{ type: "text", text: `earlier from ${senderThreadId}`, mentions: [] }],
    });
    let queue: Array<ReturnType<typeof row>> = [];
    host.harness.sdk.stub("threads.queuedMessages.list", async () => queue as never);
    const updateMock = vi.fn(async (_args: { queuedMessageId: string; expectedUpdatedAt: number; input: Array<{ text: string; visibility?: string }> }) => ({}) as never);
    host.harness.sdk.stub("threads.queuedMessages.update", updateMock as never);
    const send = (text: string) =>
      host.harness.behavior.callAgentTool("message", { to: "thr_busy", text }, { threadId: "thr_sender", projectId: alpha.id });

    // Merged into the sender's row at the tail: the earlier text stays first, then the newer one
    queue = [row("q_other", "thr_other"), row("q_mine", "thr_sender")];
    await send("PR merged, ignore the earlier status.");
    expect(sendMock).not.toHaveBeenCalled();
    expect(updateMock).toHaveBeenCalledTimes(1);
    const merged = updateMock.mock.calls[0]![0];
    expect(merged).toMatchObject({ queuedMessageId: "q_mine", expectedUpdatedAt: 7 });
    const texts = merged.input.map((block) => block.text);
    expect(texts[0]).toBe("earlier from thr_sender");
    expect(texts.at(-1)).toContain("PR merged, ignore the earlier status.");
    // The host shows a row's visible blocks back to back: a blank line keeps the two messages apart
    const shown = merged.input.filter((block) => block.visibility !== "agent-only").map((block) => block.text).join("");
    expect(shown).toMatch(/^earlier from thr_sender\n\n.*\*\*Bot message/s);

    // Never merged past another sender's later row, into a row already being dispatched, a scheduled one, or one
    // whose turn is starting, nor into a row the host queued under the sender's name (a notice, a retry)
    const tails = [
      [row("q_mine", "thr_sender"), row("q_other", "thr_other")],
      [row("q_mine", "thr_sender", "claimed", true, null)],
      [row("q_mine", "thr_sender", "scheduled", true, { kind: "time" })],
      [row("q_mine", "thr_sender", "waiting", true, { kind: "time" })],
      [row("q_mine", "thr_sender", "waiting", true, { kind: "plugin" })],
      [row("q_mine", "thr_sender", "waiting", false)],
      [row("q_mine", "thr_sender", "waiting", true, { kind: "turn-starting" })],
      [{ ...row("q_note", "thr_sender"), initiator: "system", systemNotice: { kind: "child-needs-attention" } }],
      [{ ...row("q_retry", "thr_sender"), payload: { kind: "retry" } }],
    ];
    for (const tail of tails) {
      queue = tail;
      await send("Next status.");
    }
    expect(updateMock).toHaveBeenCalledTimes(1);
    expect(sendMock).toHaveBeenCalledTimes(tails.length);

    // A failed merge sends the message on its own instead of losing it
    queue = [row("q_mine", "thr_sender")];
    updateMock.mockRejectedValueOnce(new Error("row changed"));
    await send("Final status.");
    expect(sendMock).toHaveBeenCalledTimes(tails.length + 1);
    expect(JSON.stringify(sendMock.mock.calls.at(-1))).toContain("Final status.");

    // A merge the host applied before its reply was lost is not delivered a second time
    queue = [row("q_mine", "thr_sender")];
    updateMock.mockImplementationOnce(async ({ input }) => {
      queue = [{ ...row("q_mine", "thr_sender"), content: input as never }];
      throw new Error("timed out");
    });
    await send("After timeout.");
    expect(sendMock).toHaveBeenCalledTimes(tails.length + 1);
  });

  it("a merged queued message keeps one copy of an agent-only note the sender repeats", async () => {
    const note = { type: "text" as const, text: "Report back to thr_chief.", mentions: [], visibility: "agent-only" as const };
    const update = vi.fn(async () => ({}));
    const send = vi.fn(async () => ({}));
    const bb = {
      sdk: {
        threads: {
          queuedMessages: {
            // As the host stores it: other key order, a field the plugin did not send
            list: async () => [
              { id: "q1", state: "waiting", waitingOn: { kind: "thread-busy" }, editable: true, senderThreadId: "thr_chief", initiator: "agent", systemNotice: null, payload: { kind: "inline" }, updatedAt: 3, content: [{ type: "text", text: "Status A", mentions: [] }, { visibility: "agent-only", mentions: [], text: note.text, type: "text", name: null }] },
            ],
            update,
          },
          send,
        },
      },
      log: { warn: vi.fn() },
    } as unknown as BbPluginApi;
    await sendFromThread(bb, { threadId: "thr_w", senderThreadId: "thr_chief", input: [{ type: "text", text: "Status B", mentions: [] }, note] });
    expect(send).not.toHaveBeenCalled();
    const input = (update.mock.calls[0] as unknown as [{ input: Array<{ text: string }> }])[0].input;
    expect(input.map((block) => block.text).filter((text) => text === note.text)).toHaveLength(1);
    expect(input.at(-1)!.text).toBe("Status B");
  });

  // A failed turn on thr_failed: the latest turn request is a retry of req_1, sent by `sender`.
  async function setupFailedTurn(sender: string | null) {
    const ctx = await setup();
    const { host, alpha, threads, sendMock } = ctx;
    const coordinator = await setupCoordinatorThread(ctx);
    for (const id of ["thr_failed", "thr_lander"]) threads.set(id, makeThreadResponse({ id, projectId: alpha.id }));
    const setStatus = (status: "error" | "idle" | "active") => threads.set("thr_failed", makeThreadResponse({ id: "thr_failed", projectId: alpha.id, status }));
    setStatus("error");
    // A provider failure is recorded as provider/error, shaped as observed live on f6fd718
    host.harness.sdk.stub("threads.events.list", (async ({ types }: { types: string[] }) =>
      types[0] !== "client/turn/requested"
        ? types.includes("provider/error")
          ? [{ type: "provider/error", data: { message: "Provider error", detail: "Devin resource_exhausted" } }]
          : []
        : [
            { type: "client/turn/requested", data: { requestId: "req_2", senderThreadId: null, retryOfRequestId: "req_1" } },
            { type: "client/turn/requested", data: { requestId: "req_1", senderThreadId: sender === "chief" ? coordinator.chiefThread.id : sender } },
          ]) as never);
    host.harness.sdk.stub("plugins.callRpc", (async () => ({ requestId: "req_2" })) as never);
    const fail = () => host.harness.behavior.emitThreadEvent("turn.failed", {
      threadId: "thr_failed",
      requestId: "req_2",
      turnId: null,
      errorInfo: null,
      inputAccepted: false,
      rateLimits: null,
      attemptNumber: 2,
      originPluginId: null,
    });
    const told = () => (sendMock.mock.calls as unknown as Array<[{ threadId: string; input: Array<{ text: string }> }]>).map(([args]) => args.threadId).sort();
    sendMock.mockClear();
    return { ...ctx, ...coordinator, setStatus, fail, told };
  }

  it("reports a failed Special thread to the thread that sent the failed turn and to the coordinator, once per failure", async () => {
    const ctx = await setupFailedTurn("thr_lander");
    const { host, alpha, sendMock, chiefThread, fail, told, setStatus } = ctx;
    await host.harness.behavior.callRpc("special_thread_set", {
      threadId: "thr_failed",
      botId: `projbot_${projectBotHash("/work/alpha")}`,
      name: "Reviewer",
      icon: "shield",
      instruction: "Message Reviewer.",
    });
    sendMock.mockClear();

    expect((await fail()).errors).toEqual([]);
    expect(told()).toEqual([chiefThread.id, "thr_lander"].sort());
    const text = (sendMock.mock.calls[0] as unknown as [{ input: Array<{ text: string }> }])[0].input[0]!.text;
    expect(text).toContain("**Reviewer** Special thread (thr_failed)");
    expect(text).toContain("Error: Provider error: Devin resource_exhausted");
    expect(text).toContain("`bb thread retry thr_failed`");

    // A retry that fails again is not reported, by the event or by the sweep, even when a sweep ran while it ran
    sendMock.mockClear();
    setStatus("active");
    await host.harness.behavior.runSchedule("lifecycle-sweep");
    setStatus("error");
    await fail();
    await host.harness.behavior.runSchedule("lifecycle-sweep");
    expect(sendMock).not.toHaveBeenCalled();

    // A completed turn ends the failure: the next one is reported again
    setStatus("idle");
    await host.harness.behavior.emitThreadEvent("thread.idle", { thread: makeThreadResponse({ id: "thr_failed", projectId: alpha.id }), lastAssistantText: null });
    setStatus("error");
    await fail();
    expect(told()).toEqual([chiefThread.id, "thr_lander"].sort());
  });

  it("reports a failed regular thread to its sender, or to the coordinator when no thread sent the failed turn", async () => {
    const byThread = await setupFailedTurn("thr_lander");
    await byThread.fail();
    expect(byThread.told()).toEqual(["thr_lander"]);

    const byUser = await setupFailedTurn(null);
    // BB's own failure (a turn refused at the door) is recorded as system/error
    byUser.host.harness.sdk.stub("threads.events.list", (async ({ types }: { types: string[] }) =>
      types[0] === "client/turn/requested" ? [] : [{ type: "system/error", data: { message: "Turn rejected", code: "rate_limited" } }]) as never);
    await byUser.fail();
    expect(byUser.told()).toEqual([byUser.chiefThread.id]);
    expect(JSON.stringify(byUser.sendMock.mock.calls)).toContain("Error: Turn rejected (rate_limited)");

    // The coordinator that sent it is told once
    const byChief = await setupFailedTurn("chief");
    await byChief.fail();
    expect(byChief.told()).toEqual([byChief.chiefThread.id]);

    // A sender archived since cannot act on it: the coordinator is told instead
    const archivedSender = await setupFailedTurn("thr_lander");
    archivedSender.threads.set("thr_lander", { ...archivedSender.threads.get("thr_lander")!, archivedAt: 5 });
    await archivedSender.fail();
    expect(archivedSender.told()).toEqual([archivedSender.chiefThread.id]);

    // A hidden thread is reported once too: the sweep sees it and keeps its notice
    const hidden = await setupFailedTurn("thr_lander");
    hidden.threads.set("thr_failed", { ...hidden.threads.get("thr_failed")!, visibility: "hidden" });
    await hidden.fail();
    await hidden.host.harness.behavior.runSchedule("lifecycle-sweep");
    await hidden.fail();
    expect(hidden.told()).toEqual(["thr_lander"]);

    // A failed thread of no bot is looked at once
    const ownerless = await setupFailedTurn("thr_lander");
    ownerless.setStatus("idle");
    ownerless.threads.set("thr_personal", makeThreadResponse({ id: "thr_personal", projectId: ownerless.personal.id, status: "error" }));
    const queueReads = vi.fn(async () => []);
    ownerless.host.harness.sdk.stub("threads.queuedMessages.list", queueReads as never);
    await ownerless.host.harness.behavior.runSchedule("lifecycle-sweep");
    await ownerless.host.harness.behavior.runSchedule("lifecycle-sweep");
    expect(queueReads).toHaveBeenCalledTimes(1);
    expect(ownerless.sendMock).not.toHaveBeenCalled();

    // A thread that left error before the check (a retry already ran) is not reported
    const recovered = await setupFailedTurn("thr_lander");
    recovered.setStatus("idle");
    await recovered.fail();
    expect(recovered.sendMock).not.toHaveBeenCalled();

    // A failed coordinator thread is not told about itself
    const chiefFails = await setupFailedTurn(null);
    chiefFails.threads.set(chiefFails.chiefThread.id, { ...chiefFails.threads.get(chiefFails.chiefThread.id)!, status: "error" });
    await chiefFails.host.harness.behavior.emitThreadEvent("turn.failed", {
      threadId: chiefFails.chiefThread.id,
      requestId: "req_2",
      turnId: null,
      errorInfo: null,
      inputAccepted: false,
      rateLimits: null,
      attemptNumber: 1,
      originPluginId: null,
    });
    expect(chiefFails.sendMock).not.toHaveBeenCalled();
    // ...and with no one to tell, the sweep does not look at it again
    chiefFails.setStatus("idle");
    const lookups = vi.fn(async () => []);
    chiefFails.host.harness.sdk.stub("threads.events.list", lookups as never);
    await chiefFails.host.harness.behavior.runSchedule("lifecycle-sweep");
    expect(lookups).not.toHaveBeenCalled();
  });

  it("waits for provider-retry's decision on the failed turn before looking for a retry", async () => {
    const { host, queuedByThread, sendMock, fail } = await setupFailedTurn("thr_lander");
    // provider-retry queues the retry, then records its decision; until then it reports the decision on an older turn
    let calls = 0;
    host.harness.sdk.stub("plugins.callRpc", (async () => {
      if (++calls === 1) throw new Error("provider-retry is not answering yet");
      queuedByThread.set("thr_failed", [{ id: "qmsg_retry", payload: { kind: "retry" } }] as never);
      return { requestId: "req_2" };
    }) as never);
    await fail();
    expect(calls).toBe(2);
    expect(sendMock).not.toHaveBeenCalled();
  });

  it("leaves a failure with a retry pending to that retry, and the sweep reports what the event could not", async () => {
    const { host, queuedByThread, sendMock, fail, told } = await setupFailedTurn("thr_lander");
    queuedByThread.set("thr_failed", [{ id: "qmsg_retry", payload: { kind: "retry" } }] as never);
    await fail();
    expect(sendMock).not.toHaveBeenCalled();

    // The retry was cancelled: the sweep reports the thread still in error
    queuedByThread.delete("thr_failed");
    sendMock.mockRejectedValueOnce(new Error("thread is archived"));
    await host.harness.behavior.runSchedule("lifecycle-sweep");
    expect(told()).toEqual(["thr_lander"]);
    // That send failed, so the failure is still unreported and the next sweep tries again
    sendMock.mockClear();
    await host.harness.behavior.runSchedule("lifecycle-sweep");
    expect(told()).toEqual(["thr_lander"]);
    sendMock.mockClear();
    await host.harness.behavior.runSchedule("lifecycle-sweep");
    expect(sendMock).not.toHaveBeenCalled();
  });

  async function setupAskedQuestion() {
    const ctx = await setup();
    ctx.threads.set("thr_asker", makeThreadResponse({ id: "thr_asker", projectId: ctx.alpha.id }));
    ctx.host.harness.sdk.stub("threads.timeline", async () => ({ items: [] }) as never);
    const asked = JSON.parse(
      String(
        await ctx.host.harness.behavior.callAgentTool(
          "message",
          { text: "**Ship it?**", query: [{ text: "Ship now?", kind: "confirm" }] },
          { threadId: "thr_asker", projectId: ctx.alpha.id },
        ),
      ),
    ) as { id: number };
    const stateOf = async () =>
      ((await ctx.host.harness.behavior.callRpc("get_message", { messageId: asked.id })) as { message: { state: string; answerText: string | null } })
        .message;
    const answer = (text: string) => ctx.host.harness.behavior.callRpc("answer_message", { messageId: asked.id, text });
    const kinds = () => ctx.host.harness.inspection.realtimeSignals.map((signal) => (signal.payload as { kind?: string }).kind);
    return { ...ctx, asked, stateOf, answer, kinds };
  }

  it("an Inbox answer that cannot be delivered fails and leaves the question open", async () => {
    const { sendMock, stateOf, answer, kinds } = await setupAskedQuestion();

    sendMock.mockRejectedValueOnce(new Error("send failed"));
    // The user is told the question is still open, so answering again is safe
    await expect(answer("Yes")).rejects.toThrow(/still open/);
    expect(await stateOf()).toMatchObject({ state: "open", answerText: null });
    expect(kinds()).not.toContain("answered");

    const sendsBefore = sendMock.mock.calls.length;
    await answer("Yes");
    expect(await stateOf()).toMatchObject({ state: "answered" });
    expect(sendMock).toHaveBeenCalledTimes(sendsBefore + 1);
    expect(kinds()).toContain("answered");
  });

  it("an Inbox question the user dismisses while its answer is sent is answered when the send lands", async () => {
    const { host, sendMock, asked, stateOf, answer } = await setupAskedQuestion();
    let land!: () => void;
    sendMock.mockImplementationOnce(() => new Promise((resolve) => (land = () => resolve({ ok: true as const, delivery: "sent" as const }))));

    const pending = answer("Yes");
    await vi.waitFor(() => expect(sendMock).toHaveBeenCalledTimes(1));
    await host.harness.behavior.callRpc("dismiss_message", { messageId: asked.id });
    expect(await stateOf()).toMatchObject({ state: "dismissed" });
    land();
    // The thread has the answer, so the record says so
    await expect(pending).resolves.toMatchObject({ message: { state: "answered", answerText: "Yes" } });
    expect(await stateOf()).toMatchObject({ state: "answered", answerText: "Yes" });
  });

  it("an Inbox answer whose send fails after the user dismissed the question reports it dismissed", async () => {
    const { host, sendMock, asked, stateOf, answer } = await setupAskedQuestion();
    let fail!: () => void;
    sendMock.mockImplementationOnce(() => new Promise((_, reject) => (fail = () => reject(new Error("send failed")))));

    const pending = answer("Yes");
    await vi.waitFor(() => expect(sendMock).toHaveBeenCalledTimes(1));
    await host.harness.behavior.callRpc("dismiss_message", { messageId: asked.id });
    fail();
    await expect(pending).rejects.toThrow(/was dismissed/);
    expect(await stateOf()).toMatchObject({ state: "dismissed", answerText: null });
  });

  it("an Inbox send that throws synchronously does not leave the question locked", async () => {
    const { sendMock, stateOf, answer } = await setupAskedQuestion();
    sendMock.mockImplementationOnce(() => {
      throw new Error("bridge down");
    });
    await expect(answer("First")).rejects.toThrow();
    await answer("Second");
    expect(await stateOf()).toMatchObject({ state: "answered", answerText: "Second" });
  });

  it("an Inbox answer the thread got but that could not be recorded keeps the question locked", async () => {
    const { alpha, host, sendMock, asked, stateOf, answer } = await setupAskedQuestion();
    host.bb.storage
      .database()
      .exec("CREATE TRIGGER fail_answer BEFORE UPDATE ON inbox_messages BEGIN SELECT RAISE(ABORT, 'disk error'); END");

    await expect(answer("Yes")).rejects.toThrow(/Do not answer it again/);
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(await stateOf()).toMatchObject({ state: "open" });
    // The thread already has the answer: no second delivery, and it is not listed as unanswered
    await expect(answer("Yes")).rejects.toThrow();
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(host.harness.registrations.instructionProvider!({ threadId: "thr_asker", projectId: alpha.id }) ?? "").not.toContain(
      `message #${asked.id}:`,
    );
    // The user can still clear it from the Inbox
    host.bb.storage.database().exec("DROP TRIGGER fail_answer");
    await host.harness.behavior.callRpc("dismiss_message", { messageId: asked.id });
    expect(await stateOf()).toMatchObject({ state: "dismissed" });
  });

  it("keeps an Inbox question open while its answer is sent and refuses a second answer or a dismissal", async () => {
    const { alpha, host, sendMock, asked, stateOf, answer } = await setupAskedQuestion();
    const instructions = async () => host.harness.registrations.instructionProvider!({ threadId: "thr_asker", projectId: alpha.id }) ?? "";
    const listedLine = `message #${asked.id}:`;
    expect(await instructions()).toContain(listedLine);
    let release: (() => void) | undefined;
    sendMock.mockImplementationOnce(
      () => new Promise((resolve) => (release = () => resolve({ ok: true as const, delivery: "sent" as const }))),
    );

    const first = answer("Yes");
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    const listed = (await host.harness.behavior.callRpc("inbox_list", { includeResolvedToday: true })) as { open: Array<{ id: number }> };
    expect(listed.open.map((m) => m.id)).toContain(asked.id);
    // The thread receiving the answer is not told the question is still unanswered
    expect(await instructions()).not.toContain(listedLine);
    await expect(answer("No")).rejects.toThrow();
    await host.harness.behavior.callAgentTool("dismiss_message", { messageId: asked.id }, { threadId: "thr_asker", projectId: alpha.id });
    expect(await stateOf()).toMatchObject({ state: "open" });

    release!();
    await first;
    expect(await stateOf()).toMatchObject({ state: "answered", answerText: "Yes" });
    expect(sendMock).toHaveBeenCalledTimes(1);
  });

  it("special_thread tool: project bots manage only their own Special threads; coordinators manage any project bot's", async () => {
    const { alpha, beta, threads, host, spawnMock, sendMock } = await setup();
    const alphaBotId = `projbot_${projectBotHash("/work/alpha")}`;
    const betaBotId = `projbot_${projectBotHash("/work/beta")}`;
    threads.set("thr_alpha", makeThreadResponse({ id: "thr_alpha", projectId: alpha.id }));
    threads.set("thr_alpha_2", makeThreadResponse({ id: "thr_alpha_2", projectId: alpha.id }));
    threads.set("thr_beta", makeThreadResponse({ id: "thr_beta", projectId: beta.id }));
    const asAlpha = { threadId: "thr_alpha", projectId: alpha.id };
    const call = (input: Record<string, unknown>, ctx = asAlpha) =>
      host.harness.behavior.callAgentTool("special_thread", input, ctx);

    const alphaCfg = await host.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ thread: { id: "thr_alpha" }, project: { id: alpha.id, kind: "standard", name: alpha.name } }),
    );
    expect(alphaCfg.tools.map((tool) => tool.name)).toContain("special_thread");

    // Project bot creates a Special thread on itself (botId defaults to its own bot)
    const created = JSON.parse(
      String(await call({ action: "create", name: "Reviewer", icon: "shield", instruction: "Message Reviewer before landing." })),
    ) as { threadId: string; special: { botId: string; name: string } };
    expect(created.special).toMatchObject({ botId: alphaBotId, name: "Reviewer" });
    expect(spawnMock).toHaveBeenCalledWith(expect.objectContaining({ projectId: alpha.id }));

    // ...but not on another project's bot, by create, promote, or demote
    await expect(call({ action: "create", botId: betaBotId, name: "Critic", icon: "flame", instruction: "Challenge." })).rejects.toThrow(
      /only manage its own Special threads/,
    );
    await expect(call({ action: "set", threadId: "thr_beta", botId: betaBotId, name: "Lander", icon: "merge", instruction: "Land." })).rejects.toThrow(
      /only manage its own Special threads/,
    );
    await host.harness.behavior.callRpc("special_thread_set", {
      threadId: "thr_beta",
      botId: betaBotId,
      name: "Lander",
      icon: "merge",
      instruction: "Land.",
    });
    await expect(call({ action: "remove", threadId: "thr_beta" })).rejects.toThrow(/only manage its own Special threads/);

    // Name stays unique per bot (case-insensitive) and the 4000-character limit holds
    await expect(call({ action: "set", threadId: "thr_alpha_2", name: "reviewer", icon: "shield", instruction: "Dup." })).rejects.toThrow(
      /already exists/,
    );
    await expect(call({ action: "set", threadId: "thr_alpha_2", name: "Deployer", icon: "rocket", instruction: "x".repeat(4001) })).rejects.toThrow(
      /4000/,
    );

    // create never promotes: a threadId is rejected instead of silently spawning a new thread
    await expect(call({ action: "create", threadId: "thr_alpha_2", name: "Deployer", icon: "rocket", instruction: "Deploy." })).rejects.toThrow(
      /use action "set"/,
    );

    // set edits an existing Special thread, keeping omitted fields; an empty color clears the accent
    await call({ action: "set", threadId: created.threadId, color: "#22c55e" });
    const edited = JSON.parse(
      String(await call({ action: "set", threadId: created.threadId, instruction: "Message Reviewer with the diff.", color: "" })),
    ) as { name: string; icon: string; instruction: string; color?: string };
    expect(edited).toMatchObject({ name: "Reviewer", icon: "shield", instruction: "Message Reviewer with the diff." });
    expect(edited.color).toBeUndefined();

    // Coordinator manages any project bot's Special threads, but must name the bot and it must be a project bot
    const chief = (await host.harness.behavior.callRpc("bot_create_unaffiliated", {
      name: "Chief",
      role: "Coordinator",
      avatar: { color: "#6d5efc", shape: "blob", expression: "curious", motion: "calm" },
    })) as BotRecordDto;
    const chiefThread = (await host.harness.behavior.callRpc("conversation_create", {
      kind: "unaffiliated",
      botId: chief.id,
      request: {
        projectId: "proj_personal",
        providerId: "pi",
        model: "test",
        reasoningLevel: "high",
        permissionMode: "accept-edits",
        executionInputSources: {},
        environment: { type: "host", hostId: "host_1", workspace: { type: "personal" } },
        input: [{ type: "text", text: "Coordinate Special threads", mentions: [] }],
      },
    })) as { threadId: string };
    const asChief = { threadId: chiefThread.threadId, projectId: "proj_personal" };
    await expect(call({ action: "create", name: "Critic", icon: "flame", instruction: "Challenge." }, asChief)).rejects.toThrow(/botId is required/);
    await expect(call({ action: "create", botId: chief.id, name: "Critic", icon: "flame", instruction: "Challenge." }, asChief)).rejects.toThrow(
      /project-specific/,
    );
    const promoted = JSON.parse(
      String(await call({ action: "set", threadId: "thr_alpha_2", name: "Deployer", icon: "rocket", instruction: "Deploy." }, asChief)),
    ) as { botId: string; name: string };
    expect(promoted).toMatchObject({ botId: alphaBotId, name: "Deployer" });

    // A role change reaches the Special thread as a message from the bot that made it, never from the thread itself
    sendMock.mockClear();
    await call({ action: "set", threadId: "thr_alpha_2", rolePrompt: "Deploy only tagged builds." }, asChief);
    expect(sendMock).toHaveBeenCalledWith(expect.objectContaining({ threadId: "thr_alpha_2", senderThreadId: chiefThread.threadId }));
    await call({ action: "set", threadId: "thr_alpha_2", rolePrompt: "Deploy only signed builds." }, { threadId: "thr_alpha_2", projectId: alpha.id });
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(await call({ action: "remove", threadId: "thr_beta" }, asChief)))).toEqual({ threadId: "thr_beta", removed: true });
    expect(sendMock).toHaveBeenLastCalledWith(expect.objectContaining({ threadId: "thr_beta", senderThreadId: chiefThread.threadId }));

    const state = (await host.harness.behavior.callRpc("sidebar_state", null)) as { specialThreads: Array<{ threadId: string }> };
    expect(state.specialThreads.map((s) => s.threadId).sort()).toEqual([created.threadId, "thr_alpha_2"].sort());
  });

  it("special_thread tool runs a new Special thread's first turn on the given model; set applies one from the next turn", async () => {
    const { alpha, threads, host, spawnMock, updateThreadMock } = await setup();
    threads.set("thr_alpha", makeThreadResponse({ id: "thr_alpha", projectId: alpha.id }));
    const call = (input: Record<string, unknown>) =>
      host.harness.behavior.callAgentTool("special_thread", input, { threadId: "thr_alpha", projectId: alpha.id });
    const nameOf = async (threadId: string) =>
      ((await host.harness.behavior.callRpc("sidebar_state", null)) as { specialThreads: Array<{ threadId: string; name: string }> }).specialThreads.find(
        (s) => s.threadId === threadId,
      )?.name;

    const created = JSON.parse(
      String(
        await call({
          action: "create",
          name: "Lander",
          icon: "merge",
          instruction: "Message Lander to merge.",
          providerId: "claude-code",
          model: "claude-sonnet-5-5",
          reasoningLevel: "high",
        }),
      ),
    ) as { threadId: string };
    expect(spawnMock).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: alpha.id, providerId: "claude-code", model: "claude-sonnet-5-5", reasoningLevel: "high" }),
    );

    // A taken name spawns nothing
    await expect(call({ action: "create", name: "lander", icon: "merge", instruction: "Merge." })).rejects.toThrow(/already exists/);
    expect(spawnMock).toHaveBeenCalledTimes(1);

    // Without execution fields, set leaves the thread's model alone
    await call({ action: "set", threadId: created.threadId, instruction: "Message Lander with the PR." });
    expect(updateThreadMock).not.toHaveBeenCalled();

    await call({ action: "set", threadId: created.threadId, model: "claude-opus-5-5", reasoningLevel: "low" });
    expect(updateThreadMock).toHaveBeenCalledWith({ threadId: created.threadId, model: "claude-opus-5-5", reasoningLevel: "low" });

    // A thread keeps its provider; a model the host refuses saves none of the other changes
    await expect(call({ action: "set", threadId: created.threadId, providerId: "codex" })).rejects.toThrow(/providerId/);
    updateThreadMock.mockRejectedValueOnce(new Error("Unknown model bogus"));
    await expect(call({ action: "set", threadId: created.threadId, name: "Merger", model: "bogus" })).rejects.toThrow(/Unknown model bogus/);
    expect(await nameOf(created.threadId)).toBe("Lander");
    // ...and a save the store refuses changes no model
    updateThreadMock.mockClear();
    threads.set("thr_alpha_2", makeThreadResponse({ id: "thr_alpha_2", projectId: alpha.id }));
    await call({ action: "set", threadId: "thr_alpha_2", name: "Reviewer", icon: "shield", instruction: "Review." });
    await expect(call({ action: "set", threadId: created.threadId, name: "reviewer", model: "claude-opus-5-5" })).rejects.toThrow(/already exists/);
    expect(updateThreadMock).not.toHaveBeenCalled();
    await expect(call({ action: "remove", threadId: created.threadId, model: "claude-opus-5-5" })).rejects.toThrow(/create and set/);
    expect(await nameOf(created.threadId)).toBe("Lander");
  });

  it("creates Special threads directly on project bots; cross-project delivery needs the exact thread ID", async () => {
    const { alpha, beta, threads, host, sendMock } = await setup();
    const alphaBotId = `projbot_${projectBotHash("/work/alpha")}`;
    threads.set("thr_alpha_worker", makeThreadResponse({ id: "thr_alpha_worker", projectId: alpha.id }));
    threads.set("thr_beta_worker", makeThreadResponse({ id: "thr_beta_worker", projectId: beta.id }));

    // Create Special thread directly from project bot
    const created = (await host.harness.behavior.callRpc("special_thread_create", {
      botId: alphaBotId,
      name: "Design Reviewer",
      icon: "sparkles",
      color: "#ec4899",
      instruction: "Share UI screenshots with Design Reviewer before shipping.",
      rolePrompt: "Critique UI hierarchy, contrast, and spacing.",
    })) as { threadId: string; special: { name: string; botId: string } };
    expect(created.special.name).toBe("Design Reviewer");
    expect(created.special.botId).toBe(alphaBotId);

    // Rejects creating Special thread on an unaffiliated bot
    const chief = (await host.harness.behavior.callRpc("bot_create_unaffiliated", {
      name: "Chief",
      role: "Coordinator",
      avatar: { color: "#6d5efc", shape: "blob", expression: "curious", motion: "calm" },
    })) as BotRecordDto;
    await expect(
      host.harness.behavior.callRpc("special_thread_create", {
        botId: chief.id,
        name: "Critic",
        icon: "flame",
        instruction: "Challenge assumptions",
      }),
    ).rejects.toThrow(/project-specific/);

    // Cross-project message by Special thread name is rejected
    const crossByName = await host.harness.behavior.callAgentTool(
      "message",
      { to: "Design Reviewer", text: "Review beta UI" },
      { threadId: "thr_beta_worker", projectId: beta.id },
    );
    expect(JSON.stringify(crossByName)).toContain("another project");
    expect(sendMock).not.toHaveBeenCalled();

    // Cross-project message by exact threadId is delivered: the sender named the thread explicitly
    const crossById = JSON.parse(
      String(
        await host.harness.behavior.callAgentTool(
          "message",
          { to: created.threadId, text: "Review beta UI" },
          { threadId: "thr_beta_worker", projectId: beta.id },
        ),
      ),
    ) as { delivered: boolean; threadId: string };
    expect(crossById).toEqual({ to: created.threadId, threadId: created.threadId, delivered: true });
    expect(sendMock).toHaveBeenCalledTimes(1);
    sendMock.mockClear();

    // Same-project message by threadId succeeds
    const sameProject = JSON.parse(
      String(
        await host.harness.behavior.callAgentTool(
          "message",
          { to: created.threadId, text: "Review alpha UI" },
          { threadId: "thr_alpha_worker", projectId: alpha.id },
        ),
      ),
    ) as { delivered: boolean; threadId: string };
    expect(sameProject.delivered).toBe(true);
    expect(sameProject.threadId).toBe(created.threadId);
    expect(sendMock).toHaveBeenCalledTimes(1);
  });

  it("a deleted thread's open Inbox questions are dismissed on thread.deleted", async () => {
    const { host, threads, stateOf, kinds } = await setupAskedQuestion();
    const { errors } = await host.harness.behavior.emitThreadEvent("thread.deleted", { thread: threads.get("thr_asker")! });
    expect(errors).toEqual([]);
    expect(await stateOf()).toMatchObject({ state: "dismissed" });
    expect(kinds()).toContain("dismissed");
  });

  // BB has no project.deleted event and may not send thread.deleted for every thread a deletion takes along.
  it("each sweep tick drops the state and open Inbox questions of threads that no longer exist, and changes nothing when a read fails", async () => {
    const { alpha, beta, threads, listDescendants, host, rootDir, stateOf } = await setupAskedQuestion();
    const alphaBot = `projbot_${projectBotHash("/work/alpha")}`;
    const betaBot = `projbot_${projectBotHash("/work/beta")}`;
    for (const [id, projectId] of [["thr_gone", alpha.id], ["thr_kept", alpha.id], ["thr_beta", beta.id]] as const) {
      threads.set(id, makeThreadResponse({ id, projectId }));
    }
    await host.harness.behavior.callRpc("conversation_viewed", { threadId: "thr_beta" });
    await host.harness.behavior.callRpc("conversation_viewed", { threadId: "thr_gone" });
    for (const threadId of ["thr_gone", "thr_kept"]) await host.harness.behavior.callRpc("thread_settle_set", { threadId, settled: true });
    for (const botId of [alphaBot, betaBot]) await host.harness.behavior.callRpc("bot_pin_set", { botId, pinned: true });
    const kept = JSON.parse(
      String(
        await host.harness.behavior.callAgentTool(
          "message",
          { text: "**Still here?**", query: [{ text: "Keep it?", kind: "confirm" }] },
          { threadId: "thr_kept", projectId: alpha.id },
        ),
      ),
    ) as { id: number };
    const keptState = async () =>
      ((await host.harness.behavior.callRpc("get_message", { messageId: kept.id })) as { message: { state: string } }).message.state;
    const botFiles = readdirSync(rootDir).filter((file) => file.endsWith(".md"));
    expect(botFiles).toHaveLength(2);
    // Compaction backups: of a live project bot and coordinator, of two bots whose file is gone, and a
    // directory this plugin did not name
    const chief = (await host.harness.behavior.callRpc("bot_create_unaffiliated", {
      name: "Chief",
      role: "Coordinator",
      avatar: { color: "#6d5efc", shape: "blob", expression: "curious", motion: "calm" },
    })) as BotRecordDto;
    const backup = (botId: string) => join(rootDir, "compaction-backups", botId);
    for (const botId of [alphaBot, chief.id, "projbot_0dead0", "bot_gone", "not a bot"]) {
      mkdirSync(backup(botId), { recursive: true });
      writeFileSync(join(backup(botId), "memory.md"), "## Facts\n");
    }
    const allFiles = () => readdirSync(rootDir, { recursive: true }).filter((file) => String(file).endsWith(".md")).sort();
    const filesBefore = allFiles();

    // Deleted by hand, with no events: thr_gone, the asking thread, and project beta with its thread
    for (const id of ["thr_gone", "thr_asker", "thr_beta"]) threads.delete(id);
    host.harness.sdk.stub("projects.list", (async () => [alpha]) as never);
    const state = () => readFileSync(join(rootDir, ".state.json"), "utf8");
    const before = state();

    host.harness.sdk.stub("threads.experimental_listDescendants", (async () => {
      throw new Error("host unavailable");
    }) as never);
    await host.harness.runSchedule("lifecycle-sweep");
    expect(state()).toBe(before);
    expect(await stateOf()).toMatchObject({ state: "open" });

    host.harness.sdk.stub("threads.experimental_listDescendants", listDescendants as never);
    await host.harness.runSchedule("lifecycle-sweep");
    const after = JSON.parse(state()) as {
      settledThreads: Record<string, number>;
      lastViewed: Record<string, string>;
      pinnedBotIds: string[];
    };
    expect(Object.keys(after.settledThreads)).toEqual(["thr_kept"]);
    expect(after.lastViewed).toEqual({});
    // Bot state stays, even of the deleted project's bot: no read tells that a project bot is gone
    expect(after.pinnedBotIds).toEqual([alphaBot, betaBot]);
    expect(await stateOf()).toMatchObject({ state: "dismissed" });
    expect(await keptState()).toBe("open");
    expect(allFiles()).toEqual(filesBefore.filter((file) => !/projbot_0dead0|bot_gone/.test(String(file))));
    for (const botId of [alphaBot, chief.id, "not a bot"]) expect(existsSync(backup(botId)), botId).toBe(true);
  });

  it("reconcile keeps a thread the listings miss while it is unarchived, and still forgets a deleted one", async () => {
    const { alpha, threads, listThreads, host, rootDir } = await setup();
    threads.set("thr_kept", makeThreadResponse({ id: "thr_kept", projectId: alpha.id }));
    threads.set("thr_gone", makeThreadResponse({ id: "thr_gone", projectId: alpha.id }));
    for (const threadId of ["thr_kept", "thr_gone"]) await host.harness.behavior.callRpc("thread_settle_set", { threadId, settled: true });
    threads.delete("thr_gone");
    // Unarchived between the unarchived and the archived listing, so in neither; telling that it exists
    // takes no further read of it
    host.harness.sdk.stub("threads.list", (async (args: Parameters<typeof listThreads>[0]) =>
      (await listThreads(args)).filter((t) => t.id !== "thr_kept")) as never);
    host.harness.sdk.stub("threads.get", (async () => {
      throw new Error("host unavailable");
    }) as never);
    await host.harness.runSchedule("lifecycle-sweep");
    const settled = (JSON.parse(readFileSync(join(rootDir, ".state.json"), "utf8")) as { settledThreads: object }).settledThreads;
    expect(Object.keys(settled)).toEqual(["thr_kept"]);
  });

  it("forgets a bot's routing thread once it is archived, on the event or in reconcile", async () => {
    const { alpha, beta, threads, host, rootDir, sendMock } = await setup();
    const alphaBotId = `projbot_${projectBotHash("/work/alpha")}`;
    const betaBotId = `projbot_${projectBotHash("/work/beta")}`;
    threads.set("thr_alpha_old", makeThreadResponse({ id: "thr_alpha_old", projectId: alpha.id }));
    threads.set("thr_beta_main", makeThreadResponse({ id: "thr_beta_main", projectId: beta.id }));
    for (const threadId of ["thr_alpha_old", "thr_beta_main"]) await host.harness.behavior.callRpc("conversation_viewed", { threadId });
    const routing = () => (JSON.parse(readFileSync(join(rootDir, ".state.json"), "utf8")) as { routingThreads: Record<string, string> }).routingThreads;
    expect(routing()).toEqual({ [alphaBotId]: "thr_alpha_old", [betaBotId]: "thr_beta_main" });

    // Archived while the plugin missed the event: the reconcile pass drops it and keeps the live one
    threads.set("thr_alpha_old", makeThreadResponse({ id: "thr_alpha_old", projectId: alpha.id, archivedAt: 5 }));
    await host.harness.runSchedule("lifecycle-sweep");
    expect(routing()).toEqual({ [betaBotId]: "thr_beta_main" });

    const { errors } = await host.harness.behavior.emitThreadEvent("thread.archived", {
      thread: makeThreadResponse({ id: "thr_beta_main", projectId: beta.id, archivedAt: 6 }),
    });
    expect(errors).toEqual([]);
    expect(routing()).toEqual({});

    // A Special thread found archived on delivery is demoted without becoming the bot's routing thread
    threads.set("thr_lander", makeThreadResponse({ id: "thr_lander", projectId: alpha.id }));
    await host.harness.behavior.callRpc("special_thread_set", { threadId: "thr_lander", botId: alphaBotId, name: "Lander", icon: "merge", instruction: "Land." });
    await host.harness.behavior.callRpc("conversation_viewed", { threadId: "thr_lander" });
    threads.set("thr_lander", makeThreadResponse({ id: "thr_lander", projectId: alpha.id, archivedAt: 7 }));
    threads.set("thr_alpha_worker", makeThreadResponse({ id: "thr_alpha_worker", projectId: alpha.id }));
    const refused = await host.harness.behavior.callAgentTool("message", { to: "Lander", text: "Merge?" }, { threadId: "thr_alpha_worker", projectId: alpha.id });
    expect(JSON.stringify(refused)).toContain("has been demoted");
    expect(routing()).toEqual({});

    // Removing a Special thread archived behind the plugin's back sends it nothing
    threads.set("thr_reviewer", makeThreadResponse({ id: "thr_reviewer", projectId: alpha.id }));
    await host.harness.behavior.callRpc("special_thread_set", { threadId: "thr_reviewer", botId: alphaBotId, name: "Reviewer", icon: "shield", instruction: "Review." });
    threads.set("thr_reviewer", makeThreadResponse({ id: "thr_reviewer", projectId: alpha.id, archivedAt: 8 }));
    sendMock.mockClear();
    await host.harness.behavior.callRpc("conversation_viewed", { threadId: "thr_reviewer" });
    await host.harness.behavior.callRpc("special_thread_remove", { threadId: "thr_reviewer" });
    expect(sendMock).not.toHaveBeenCalled();
    expect(routing()).toEqual({});
    const specials = (await host.harness.behavior.callRpc("sidebar_state", null)) as { specialThreads: unknown[] };
    expect(specials.specialThreads).toEqual([]);
  });

  it("skips a scheduled lifecycle sweep while the previous one is still running", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "pb-sweep-guard-"));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const list = vi.fn(async () => {
      await gate;
      return [];
    });
    const host = createFakePluginHost({
      pluginId: "bb-project-bots",
      settings: { autoArchiveSettled: true },
      sdk: { projects: { list: async () => [] }, threads: { list } },
    });
    await createProjectBotsServer({ rootDir })(host.bb);
    cleanups.push(async () => {
      await host.harness.lifecycle.dispose();
      rmSync(rootDir, { recursive: true, force: true });
    });
    const before = list.mock.calls.length;
    const first = host.harness.runSchedule("lifecycle-sweep");
    await vi.waitFor(() => expect(list.mock.calls.length).toBe(before + 1));
    await host.harness.runSchedule("lifecycle-sweep");
    expect(list.mock.calls.length).toBe(before + 1);
    release();
    await first;
    const perSweep = list.mock.calls.length - before;
    await host.harness.runSchedule("lifecycle-sweep");
    expect(list.mock.calls.length).toBe(before + 2 * perSweep);
  });
});
