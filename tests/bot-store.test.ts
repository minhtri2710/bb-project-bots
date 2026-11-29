import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createBotStore } from "../lib/bot-store";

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
          // A hand-edited value that is no ID is left out, not sent to the host
          routingThreads: { bot_b: "thr_routed", bot_c: 5 },
          lastUsedAt: { bot_a: 1 },
          pinnedBotIds: ["bot_a"],
          settledBotIds: [],
          settledThreads: { thr_settled: 1, thr_malformed: "yesterday" },
          threadOrder: { bot_a: ["thr_ordered"] },
          specialThreads: {
            thr_special: { threadId: "thr_special", botId: "bot_a", name: "Lander", icon: "merge", instruction: "Land.", createdAt: 1, updatedAt: 1 },
          },
          dreamConfig: { enabled: false, providerId: "", model: "", intervalMinutes: 60 },
          dreamThreadId: "thr_dream",
          dreamState: {
            bot_a: { lastDreamAt: null, lastDreamSummary: null, lastDreamError: null, processedThreadSeq: { thr_processed: 1 } },
            bot_b: null,
            bot_c: { processedThreadSeq: "abc" },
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
});
