import { describe, expect, it } from "vitest";
import {
  applyMemoryOperation,
  DEFAULT_MEMORY_TEMPLATE,
  MEMORY_MAX_CHARS,
  deterministicAvatar,
  parseBotMarkdown,
  projectBotHash,
  serializeBotMarkdown,
  type BotFrontmatter,
} from "../lib/bot-file";
import { analyzeMemoryDecay } from "../lib/memory-decay";

describe("bot-file frontmatter and memory operations", () => {
  it("hashes project paths to 6 hex chars deterministically", () => {
    const h1 = projectBotHash("/home/tobi/src/alpha");
    const h2 = projectBotHash("/home/tobi/src/alpha");
    const h3 = projectBotHash("/home/tobi/src/beta");
    expect(h1).toMatch(/^[0-9a-f]{6}$/);
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
    expect(deterministicAvatar("/home/tobi/src/alpha")).toEqual(deterministicAvatar("/home/tobi/src/alpha"));
  });

  it("round-trips frontmatter and markdown memory cleanly", () => {
    const fm: BotFrontmatter = {
      id: "projbot_a1b2c3",
      kind: "project",
      projectId: "proj_1",
      projectPath: "/home/tobi/src/alpha",
      name: "Alpha: Main",
      role: "Project Bot",
      color: "#6d5efc",
      shape: "blob",
      expression: "curious",
      motion: "calm",
      soul: "Line one\nLine two with: colons",
      createdAt: 1000,
      updatedAt: 2000,
    };
    const serialized = serializeBotMarkdown(fm, "## Facts\n- Uses Vitest\n");
    const parsed = parseBotMarkdown(serialized);
    expect(parsed.frontmatter).toEqual(fm);
    expect(parsed.body).toBe("## Facts\n- Uses Vitest\n");
  });

  it("supports fact, lesson, preference, add, append, forget, replace, read", () => {
    let body = DEFAULT_MEMORY_TEMPLATE;

    const r1 = applyMemoryOperation(body, { action: "fact", text: "Uses pnpm workspaces" });
    expect(r1.changed).toBe(true);
    expect(r1.body).toMatch(/## Facts\n- Uses pnpm workspaces \[\d{4}-\d{2}-\d{2} \| high\]/);
    body = r1.body;

    // Duplicate fact is idempotent
    const rDup = applyMemoryOperation(body, { action: "fact", text: "Uses pnpm workspaces" });
    expect(rDup.changed).toBe(false);

    const r2 = applyMemoryOperation(body, { action: "lesson", text: "Run typecheck before build", confidence: "medium" });
    expect(r2.body).toMatch(/## Lessons\n- Run typecheck before build \[\d{4}-\d{2}-\d{2} \| medium\]/);
    body = r2.body;

    const r3 = applyMemoryOperation(body, { action: "preference", text: "Keep PRs small" });
    expect(r3.body).toMatch(/## Preferences\n- Keep PRs small \[\d{4}-\d{2}-\d{2} \| high\]/);
    body = r3.body;

    const r4 = applyMemoryOperation(body, { action: "add", section: "notes", text: "Check CI logs" });
    expect(r4.body).toMatch(/## Notes\n- Check CI logs \[\d{4}-\d{2}-\d{2} \| high\]/);
    body = r4.body;

    const r5 = applyMemoryOperation(body, { action: "append", text: "Extra context paragraph." });
    expect(r5.body).toContain("Extra context paragraph.");
    body = r5.body;

    const r6 = applyMemoryOperation(body, { action: "forget", text: "Keep PRs small" });
    expect(r6.changed).toBe(true);
    expect(r6.body).not.toContain("Keep PRs small");
    body = r6.body;

    const rRead = applyMemoryOperation(body, { action: "read" });
    expect(rRead.changed).toBe(false);
    expect(rRead.body).toBe(body);

    const compacted = "## Facts\n- Compacted\n\n## Lessons\n\n## Preferences\n\n## Notes\n";
    const rReplace = applyMemoryOperation(body, { action: "replace", text: compacted });
    expect(rReplace.changed).toBe(true);
    expect(rReplace.body).toBe(compacted);
  });

  it("replace must keep the Facts, Lessons, and Preferences headings", () => {
    const body = "## Facts\n- A\n\n## Lessons\n- B\n\n## Deploy\n- C\n";
    expect(() => applyMemoryOperation(body, { action: "replace", text: "## Facts\n- A\n\n## Deploy\n- C" })).toThrow();
    expect(() => applyMemoryOperation(body, { action: "replace", text: "" })).toThrow();
    // Other sections may be merged away
    expect(applyMemoryOperation(body, { action: "replace", text: "## Facts\n- A; C\n\n## Lessons\n- B" }).body).toBe("## Facts\n- A; C\n\n## Lessons\n- B\n");
  });

  it("allows a change that shrinks memory already over the limit", () => {
    const body = `## Facts\n- ${"x".repeat(MEMORY_MAX_CHARS)}\n- Stale entry\n`;
    expect(applyMemoryOperation(body, { action: "forget", text: "Stale entry" }).changed).toBe(true);
    expect(() => applyMemoryOperation(body, { action: "fact", text: "New" })).toThrow();
    expect(applyMemoryOperation(body.replace(/\n/g, "\r\n"), { action: "forget", text: "Absent" }).changed).toBe(false);
  });

  it("forget removes only an exact entry and lists candidates for a partial text", () => {
    const body = "## Facts\n- Deploy flow: `main` then reload [2026-11-28 | medium]\n- Keep PRs small and focused [2026-11-28 | high]\n";
    expect(applyMemoryOperation(body, { action: "forget", text: "Deploy  flow: `main` then reload [2026-11-01 | low]" }).body).toBe(
      "## Facts\n- Keep PRs small and focused [2026-11-28 | high]\n",
    );
    // A partial text, a different case, or the tag alone deletes nothing
    expect(() => applyMemoryOperation(body, { action: "forget", text: "Keep PRs small" })).toThrow("Keep PRs small and focused");
    // A section that misses also lists the entry where it is
    expect(() => applyMemoryOperation(body, { action: "forget", text: "Keep PRs small and focused", section: "lessons" })).toThrow("Keep PRs small and focused");
    expect(() => applyMemoryOperation(body, { action: "forget", text: "keep prs small and focused" })).toThrow();
    expect(applyMemoryOperation(body, { action: "forget", text: "2026-11-28 | high" }).changed).toBe(false);
    expect(applyMemoryOperation(body, { action: "forget", text: "## Facts" }).changed).toBe(false);
  });

  it("forget removes every copy of an entry, or only those in the given section, and only bullets", () => {
    const body = "## Facts\n- Use pnpm [2026-11-01 | low]\n- Use pnpm [2026-11-28 | high]\n- Use `Pnpm`\nUse pnpm\n\n## Deploy\n- Use pnpm\n";
    expect(applyMemoryOperation(body, { action: "forget", text: "Use pnpm", section: "facts" }).body).toBe(
      "## Facts\n- Use `Pnpm`\nUse pnpm\n\n## Deploy\n- Use pnpm\n",
    );
    expect(applyMemoryOperation(body, { action: "forget", text: "Use pnpm" }).body).toBe("## Facts\n- Use `Pnpm`\nUse pnpm\n\n## Deploy\n");
    expect(() => applyMemoryOperation("## Notes\nfree note line [2026-11-01 | low]\n", { action: "forget", text: "free note line" })).toThrow();
    // A "###" heading stays inside its "##" section
    expect(applyMemoryOperation("## Facts\n### Deploy\n- Use pnpm\n", { action: "forget", text: "Use pnpm", section: "facts" }).changed).toBe(true);
  });
});

describe("memory-decay", () => {
  it("classifies entries across Rune forgetting-curve buckets", () => {
    const now = Date.parse("2026-11-23T12:00:00Z");
    const memory = [
      "## Facts",
      "- Fresh item [2026-11-20 | high]",
      "- Soft stale item [2026-10-25 | medium]",
      "- Hard stale item [2026-09-15 | low]",
      "- Prune candidate [2026-07-01 | low]",
      "- Untagged legacy note",
    ].join("\n");
    const report = analyzeMemoryDecay(memory, now);
    expect(report.counts.fresh).toBe(1);
    expect(report.counts["soft-stale"]).toBe(1);
    expect(report.counts["hard-stale"]).toBe(1);
    expect(report.counts["prune-candidate"]).toBe(1);
    expect(report.counts.untagged).toBe(1);
    expect(report.staleCount).toBe(3);
  });
});
