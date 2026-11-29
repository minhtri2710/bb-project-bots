import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { MEMORY_MAX_CHARS, MemoryLimitError } from "../lib/bot-file";
import { createBotStore, UnreadableStateError } from "../lib/bot-store";

describe("bot store runtime state", () => {
  it("stores an inherited owner only for a thread with no binding, so an explicit one always wins", () => {
    const rootDir = mkdtempSync(join(tmpdir(), "pb-store-"));
    try {
      const store = createBotStore(rootDir);
      store.bindThread("thr_explicit", "bot_scout");
      expect(store.inheritBindings([{ threadId: "thr_explicit", botId: "bot_chief" }, { threadId: "thr_child", botId: "bot_chief" }])).toBe(true);
      expect(store.allBindings()).toEqual(
        expect.arrayContaining([{ threadId: "thr_explicit", botId: "bot_scout" }, { threadId: "thr_child", botId: "bot_chief" }]),
      );
      // An explicit binding replaces an inherited one
      store.bindThread("thr_child", "bot_scout");
      expect(store.threadBinding("thr_child")).toBe("bot_scout");
      // A thread order keeps only IDs the state can hold, once each
      expect(store.setThreadOrder("bot_scout", ["thr_1", "thr a", " ", "thr_1"])).toEqual(["thr_1"]);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it("names every thread its state holds, and forgetting them leaves none behind", () => {
    const rootDir = mkdtempSync(join(tmpdir(), "pb-store-"));
    try {
      writeFileSync(
        join(rootDir, ".state.json"),
        JSON.stringify({
          threadBindings: { thr_bound: "bot_a" },
          lastViewed: { bot_a: "thr_viewed" },
          routingThreads: { bot_b: "thr_routed" },
          lastUsedAt: { bot_a: 1 },
          pinnedBotIds: ["bot_a"],
          settledBotIds: [],
          settledThreads: { thr_settled: 1 },
          threadOrder: { bot_a: ["thr_ordered"] },
          specialThreads: {
            thr_special: { threadId: "thr_special", botId: "bot_a", name: "Lander", icon: "merge", instruction: "Land.", createdAt: 1, updatedAt: 1 },
          },
          dreamConfig: { enabled: false, providerId: "", model: "", intervalMinutes: 60 },
          dreamThreadId: "thr_dream",
          dreamState: {
            bot_a: { lastDreamAt: null, lastDreamSummary: null, lastDreamError: null, processedThreadSeq: { thr_processed: 1 } },
          },
          assignedBy: { thr_assigned: "thr_assigner" },
        }),
      );
      const store = createBotStore(rootDir);

      const referenced = store.referencedThreadIds();
      expect(referenced.sort()).toEqual(
        ["thr_bound", "thr_viewed", "thr_routed", "thr_settled", "thr_ordered", "thr_special", "thr_dream", "thr_processed", "thr_assigned", "thr_assigner"].sort(),
      );
      expect(store.forgetState({ threadIds: referenced })).toBe(true);
      expect(store.referencedThreadIds()).toEqual([]);
      // Bot state stays
      const state = JSON.parse(readFileSync(join(rootDir, ".state.json"), "utf8")) as { pinnedBotIds: string[]; lastUsedAt: object };
      expect(state).toMatchObject({ pinnedBotIds: ["bot_a"], lastUsedAt: { bot_a: 1 } });
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it("never resets or writes over a state file it cannot read, and keeps a copy of it", () => {
    const special = { threadId: "thr_other", botId: "bot_a", name: "Lander", icon: "merge", instruction: "Land.", createdAt: 1, updatedAt: 1 };
    // Not JSON, not an object, or a field of another shape: the file is not read in part
    const unreadables = [
      '{"pinnedBotIds": ["bot_a"]',
      "[]",
      JSON.stringify({ pinnedBotIds: ["bot_a"], routingThreads: { bot_c: 5 } }),
      JSON.stringify({ pinnedBotIds: ["bot_a"], specialThreads: { thr_mismatch: special } }),
      // A field it does not know would be dropped by the next save
      JSON.stringify({ pinnedBotIds: ["bot_a"], composeTargets: {} }),
      // Or a value the sidebar contract refuses, a thread listed twice, a blank ID
      JSON.stringify({ pinnedBotIds: ["bot_a"], dreamConfig: { enabled: false, providerId: "", model: "", intervalMinutes: 2000 } }),
      JSON.stringify({ pinnedBotIds: ["bot_a"], threadOrder: { bot_a: ["thr_1", "thr_1"] } }),
      JSON.stringify({ pinnedBotIds: [" "] }),
      JSON.stringify({
        pinnedBotIds: ["bot_a"],
        dreamState: { bot_a: { lastDreamAt: null, lastDreamSummary: null, lastDreamError: null, processedThreadSeq: {}, runs: 1 } },
      }),
    ];
    for (const unreadable of unreadables) {
      const rootDir = mkdtempSync(join(tmpdir(), "pb-store-"));
      try {
        writeFileSync(join(rootDir, ".state.json"), unreadable);
        expect(() => createBotStore(rootDir).pinnedBotIds(), unreadable).toThrow(UnreadableStateError);
        const copies = readdirSync(rootDir).filter((file) => file.startsWith(".state.json.unreadable-"));
        expect(copies.map((copy) => readFileSync(join(rootDir, copy), "utf8"))).toEqual([unreadable]);
      } finally {
        rmSync(rootDir, { recursive: true, force: true });
      }
    }

    // No write, and no deletion of a bot, goes ahead
    const rootDir = mkdtempSync(join(tmpdir(), "pb-store-"));
    try {
      const statePath = join(rootDir, ".state.json");
      writeFileSync(statePath, unreadables[0]!);
      const store = createBotStore(rootDir);
      expect(() => store.setPinned("bot_b", true)).toThrow(UnreadableStateError);
      expect(() => store.forgetState({ threadIds: ["thr_x"] })).toThrow(UnreadableStateError);
      const botDir = join(rootDir, "unaffiliated", "bot_a");
      mkdirSync(botDir, { recursive: true });
      expect(() => store.deleteUnaffiliatedBot("bot_a")).toThrow(UnreadableStateError);
      expect(existsSync(botDir)).toBe(true);
      expect(readFileSync(statePath, "utf8")).toBe(unreadables[0]);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it("keeps a staged coordinator or start when the thread it was staged for cannot be bound yet", () => {
    const rootDir = mkdtempSync(join(tmpdir(), "pb-store-"));
    try {
      const store = createBotStore(rootDir);
      const bot = store.createUnaffiliatedBot({
        name: "Scout",
        role: "Coordinator",
        avatar: { color: "#6d5efc", shape: "blob", expression: "curious", motion: "calm" },
      });
      store.stageComposeTarget(bot.id, "proj_personal");
      const statePath = join(rootDir, ".state.json");
      writeFileSync(statePath, "{");
      expect(() => store.takeComposeTarget("proj_personal", "thr_a")).toThrow(UnreadableStateError);
      rmSync(statePath);
      expect(store.takeComposeTarget("proj_personal", "thr_a")).toBe(bot.id);
      expect(store.threadBinding("thr_a")).toBe(bot.id);

      // Held for its thread, it does not expire
      store.stageComposeTarget(bot.id, "proj_personal");
      store.holdComposeTarget("proj_personal", "thr_held");
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60 * 60_000);
      try {
        expect(store.takeComposeTarget("proj_personal", "thr_held")).toBe(bot.id);
      } finally {
        vi.restoreAllMocks();
      }

      // Any failure to bind keeps it for the thread that tried
      store.stageComposeTarget(bot.id, "proj_personal");
      expect(() => store.takeComposeTarget("proj_personal", "")).toThrow();
      expect(store.takeComposeTarget("proj_personal", "thr_c")).toBeNull();

      // A coordinator start too
      store.stageStart("tok", { botId: bot.id, kind: "unaffiliated", projectId: "proj_personal" });
      writeFileSync(statePath, "{");
      expect(() => store.takeStart("tok", "thr_b")).toThrow(UnreadableStateError);
      rmSync(statePath);
      expect(store.takeStart("tok", "thr_b")).toMatchObject({ botId: bot.id });
      expect(store.threadBinding("thr_b")).toBe(bot.id);

      // A bot ID the state could not hold is not taken from a hand-edited file
      writeFileSync(bot.filePath, readFileSync(bot.filePath, "utf8").replace(/^id: .*$/m, 'id: "my bot"'));
      expect(store.readUnaffiliatedBot(bot.id)?.id).toBe(bot.id);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it("keeps a byte-exact copy of a state file that is not UTF-8", () => {
    const rootDir = mkdtempSync(join(tmpdir(), "pb-store-"));
    try {
      // Valid JSON once a decoder replaces the stray byte
      const bytes = Buffer.concat([Buffer.from('{"pinnedBotIds":["bot_'), Buffer.from([0xff]), Buffer.from('"]}')]);
      writeFileSync(join(rootDir, ".state.json"), bytes);
      expect(() => createBotStore(rootDir).pinnedBotIds()).toThrow(UnreadableStateError);
      const copy = readdirSync(rootDir).find((file) => file.startsWith(".state.json.unreadable-"))!;
      expect(readFileSync(join(rootDir, copy)).equals(bytes)).toBe(true);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it("reads a state file that starts with a BOM", () => {
    const rootDir = mkdtempSync(join(tmpdir(), "pb-store-"));
    try {
      writeFileSync(join(rootDir, ".state.json"), `\uFEFF${JSON.stringify({ pinnedBotIds: ["bot_a"] })}`);
      expect(createBotStore(rootDir).pinnedBotIds()).toEqual(["bot_a"]);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it("fails the same way when its state file cannot be opened", () => {
    const rootDir = mkdtempSync(join(tmpdir(), "pb-store-"));
    try {
      mkdirSync(join(rootDir, ".state.json"));
      const store = createBotStore(rootDir);
      expect(() => store.pinnedBotIds()).toThrow(UnreadableStateError);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it("refuses to save state that would not read back", () => {
    const rootDir = mkdtempSync(join(tmpdir(), "pb-store-"));
    try {
      const store = createBotStore(rootDir);
      store.bindThread("thr_a", "bot_a");
      const before = readFileSync(join(rootDir, ".state.json"), "utf8");
      expect(() => store.bindThread("", "bot_a")).toThrow();
      expect(readFileSync(join(rootDir, ".state.json"), "utf8")).toBe(before);
      expect(store.threadBinding("thr_a")).toBe("bot_a");
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it("refuses to write over a bot file whose frontmatter it cannot read", () => {
    const rootDir = mkdtempSync(join(tmpdir(), "pb-store-"));
    try {
      const store = createBotStore(rootDir);
      const bot = store.createUnaffiliatedBot({
        name: "Chief",
        role: "Coordinator",
        avatar: { color: "#6d5efc", shape: "blob", expression: "curious", motion: "calm" },
      });
      const written = readFileSync(bot.filePath, "utf8");
      const edits = [
        // A multi-line soul
        written.replace(/^soul: .*$/m, "soul: |\n  Line one.\n  Line two."),
        // No closing ---: the frontmatter would be read as memory
        written.replace(/\n---\n/, "\n"),
        // A key this plugin does not write
        written.replace(/^soul: /m, "model: opus\nsoul: "),
      ];
      for (const edited of edits) {
        writeFileSync(bot.filePath, edited);
        expect(() => store.updateBotMemory({ kind: "unaffiliated", botId: bot.id }, { action: "fact", text: "New" })).toThrow();
        expect(() => store.updateUnaffiliatedBot(bot.id, { name: "Renamed" })).toThrow();
        expect(readFileSync(bot.filePath, "utf8")).toBe(edited);
        // Reading writes nothing, so it still works
        expect(store.updateBotMemory({ kind: "unaffiliated", botId: bot.id }, { action: "read" }).changed).toBe(false);
      }
      // Even a write over the memory limit is refused as such, before it could start a compaction
      writeFileSync(bot.filePath, `${edits[0]}\n- ${"x".repeat(MEMORY_MAX_CHARS)}\n`);
      let refused: unknown;
      try {
        store.updateBotMemory({ kind: "unaffiliated", botId: bot.id }, { action: "fact", text: "New" });
      } catch (error) {
        refused = error;
      }
      expect(refused).toBeInstanceOf(Error);
      expect(refused).not.toBeInstanceOf(MemoryLimitError);
      // A file it reads in full is written as before
      writeFileSync(bot.filePath, written);
      expect(store.updateBotMemory({ kind: "unaffiliated", botId: bot.id }, { action: "fact", text: "New" }).changed).toBe(true);

      // Project bots too
      const project = { id: "proj_a", kind: "standard" as const, name: "A", sources: [{ id: "src_a", hostId: "host_1", path: "/work/a", isDefault: true }] };
      const projectBot = store.ensureProjectBot(project).bot;
      const projectEdited = readFileSync(projectBot.filePath, "utf8").replace(/^soul: .*$/m, "soul: |\n  Line one.");
      writeFileSync(projectBot.filePath, projectEdited);
      expect(() => store.updateBotMemory({ kind: "project", project }, { action: "fact", text: "New" })).toThrow();
      expect(readFileSync(projectBot.filePath, "utf8")).toBe(projectEdited);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});
