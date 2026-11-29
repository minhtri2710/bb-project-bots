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
import { analyzeMemoryDecay, untracedMemoryBlocks } from "../lib/memory-decay";
import { buildDreamPrompt } from "../lib/dream-runner";
import type { BotRecord } from "../lib/bot-store";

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
      soul: "Line one\nLine two with: colons\u2028and a line separator # not a comment",
      createdAt: 1000,
      updatedAt: 2000,
    };
    const serialized = serializeBotMarkdown(fm, "## Facts\n- Uses Vitest\n");
    const parsed = parseBotMarkdown(serialized);
    expect(parsed.frontmatter).toEqual(fm);
    expect(parsed.body).toBe("## Facts\n- Uses Vitest\n");
    // Names YAML would read as something else are written so they read back
    for (const name of ["yes", "N", "1e5", "0x1F", ".inf", "-", "1_000", "12:30", "007", "2026-11-30", "You're Chief, R&D"]) {
      expect(parseBotMarkdown(serializeBotMarkdown({ ...fm, name }, "")), name).toMatchObject({ frontmatter: { name }, frontmatterError: null });
    }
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

const original = [
  "# Memory",
  "## Facts",
  "- Devin MCP list_wiki_repos fails from Chief of Staff [2026-11-29 | high]",
  "- Deploy needs a reload [2026-11-28 | medium]",
  "- Restart the queue",
  "  only if it hangs [2026-11-29 | high]",
  "- Restart the worker",
  "only if it hangs [2026-11-29 | high]",
  "- Cache works [2026-11-29 | high]",
  "  - except on Windows",
  "- Retry the job",
  "",
  "  unless it is paid [2026-11-29 | high]",
  "````sh",
  "## not a heading",
  "```",
  "````",
  "~~~",
  "## not one either",
  "~~~",
  "```inline``` is not a fence",
  "```",
  "code",
  "```",
  "Note right after a fence [2026-11-29 | high]",
  "- Short entry [2026-11-29 | high]",
  "- Run the migration",
  "  ```",
  "  npm run migrate",
  "  ```",
  "  only on staging [2026-11-29 | high]",
  "### Prod",
  "- DB is read-only [2026-11-29 | high]",
  "### Staging",
  "- DB is writable [2026-11-29 | high]",
  "",
  "Untagged note about the sandbox",
  "",
  "## Lessons",
  "A paragraph right under its heading",
  "## Preferences",
].join("\n");
const body = (...lines: string[]) => lines.join("\n");

describe("parseBotMarkdown frontmatter errors", () => {
  it("reads one-line key: value frontmatter and blank lines, and marks what it cannot read", () => {
    expect(parseBotMarkdown("\uFEFF---\nname: R&D Bot\n\nrole: \"Lead\"\nsoul: You're Chief, a coordinator.\n---\nBody\n")).toEqual({
      frontmatter: { name: "R&D Bot", role: "Lead", soul: "You're Chief, a coordinator." },
      body: "Body\n",
      frontmatterError: null,
    });
    expect(parseBotMarkdown("---\n---\nBody\n")).toEqual({ frontmatter: {}, body: "Body\n", frontmatterError: null });
    expect(parseBotMarkdown("Body only\n").frontmatterError).toBeNull();
    const unread = [
      "---\nname: Chief\nBody\n",
      "--- \nname: Chief\n---\nBody\n",
      "\n---\nname: Chief\n---\nBody\n",
      "---\nsoul: |\n  Line one.\n---\n",
      "---\nsoul: >-\n---\n",
      "---\nname: Chief\n  continued\n---\n",
      "---\nmodel: opus\n---\n",
      "---\nname: A\nname: B\n---\n",
      '---\nsoul: "You are X.\nNote: be brief."\n---\n',
      '---\nsoul: "bad \\q escape"\n---\n',
      "---\nsoul: 'You are X.\n---\n",
      "---\nrole: 'Lead' ops'\n---\n",
      // Comments, which a rewrite would drop
      "---\n# a note\nname: Chief\n---\n",
      "---\nname: Chief # a note\n---\n",
      "---\nrole: # a note\n---\n",
      // Plain values YAML reads as something else, or of another type than the key's
      "---\nrole: ~\n---\n",
      "---\nrole: yes\n---\n",
      "---\nrole: 1e3\n---\n",
      "---\nrole: 2026-11-30\n---\n",
      "---\nrole: Lead: ops\n---\n",
      "---\nrole: [a, b]\n---\n",
      "---\nname:Chief\n---\n",
      "---\ncreatedAt: 1.7e12\n---\n",
      '---\ncreatedAt: "1000"\n---\n',
    ];
    for (const raw of unread) expect(parseBotMarkdown(raw).frontmatterError, raw).not.toBeNull();
    // What it cannot rewrite is still read as written
    expect(parseBotMarkdown("---\nname: Chief # lead\nname: Other\n---\n").frontmatter).toEqual({ name: "Chief # lead" });
  });
});

describe("untracedMemoryBlocks", () => {
  it("accepts dropping whole entries and a code block, keeping the rest as written", () => {
    expect(untracedMemoryBlocks(original, original)).toEqual([]);
    const condensed = body(
      "# Memory",
      "## Facts",
      "- Deploy needs a reload [2026-11-28 | medium]",
      "- Restart the queue",
      "  only if it hangs [2026-11-29 | high]",
      // The code block before it dropped, the note after it kept; the blank line keeps it out of the item above
      "",
      "Note right after a fence [2026-11-29 | high]",
      "### Staging",
      "- DB is writable [2026-11-29 | high]",
      "## Lessons",
      "## Preferences",
    );
    expect(untracedMemoryBlocks(original, condensed)).toEqual([]);
  });

  it("reads a fence that never closes as a plain line, so the headings after it stay headings", () => {
    const memory = body("## Facts", "- Run", "  ```", "  npm x", "- Keep me", "", "## Lessons", "- L1", "", "## Preferences", "- P1");
    expect(untracedMemoryBlocks(memory, body("## Facts", "- Keep me", "", "## Lessons", "", "## Preferences", "- P1"))).toEqual([]);
  });

  it("quotes the memory in the Dream prompt with a fence no code block inside it can close", () => {
    const memory = body("## Facts", "````", "```", "x", "````", "- After the fence [2026-11-29 | high]");
    const prompt = buildDreamPrompt({ id: "b", name: "B", memory } as BotRecord, [], Date.now(), 6000);
    expect(prompt).toContain(`\`\`\`\`\`markdown\n${memory}\n\`\`\`\`\``);
  });

  it("rejects anything but a kept original entry in its place", () => {
    const facts = (...lines: string[]) => body("# Memory", "## Facts", ...lines, "## Lessons", "## Preferences");
    const cases: Array<[string, string, string]> = [
      ["new entry", facts("- Devin MCP works from Chief of Staff [2026-11-29 | high]"), "- Devin MCP works from Chief of Staff [2026-11-29 | high]"],
      ["shortened entry", facts("- Devin MCP list_wiki_repos fails [2026-11-29 | high]"), "- Devin MCP list_wiki_repos fails [2026-11-29 | high]"],
      ["re-tagged entry", facts("- Deploy needs a reload [2026-11-28 | high]"), "- Deploy needs a reload [2026-11-28 | high]"],
      ["indented condition dropped", facts("- Restart the queue"), "- Restart the queue"],
      ["unindented condition dropped", facts("- Restart the worker"), "- Restart the worker"],
      [
        "condition after a code block in the entry dropped",
        facts("- Run the migration", "  ```", "  npm run migrate", "  ```"),
        "- Run the migration\n  ```\n  npm run migrate\n  ```",
      ],
      ["exception sub-item dropped", facts("- Cache works [2026-11-29 | high]"), "- Cache works [2026-11-29 | high]"],
      ["condition after a blank line dropped", facts("- Retry the job"), "- Retry the job"],
      ["line of a tilde fence made a heading", facts("## not one either"), "## not one either"],
      [
        "entries reordered",
        facts("- Deploy needs a reload [2026-11-28 | medium]", "- Devin MCP list_wiki_repos fails from Chief of Staff [2026-11-29 | high]"),
        "- Devin MCP list_wiki_repos fails from Chief of Staff [2026-11-29 | high]",
      ],
      ["moved to another subsection", facts("### Prod", "### Staging", "- DB is read-only [2026-11-29 | high]"), "- DB is read-only [2026-11-29 | high]"],
      ["subsection heading dropped, its entry kept", facts("- DB is read-only [2026-11-29 | high]"), "- DB is read-only [2026-11-29 | high]"],
      ["moved to another section", body("# Memory", "## Facts", "## Lessons", "- Deploy needs a reload [2026-11-28 | medium]", "## Preferences"), "- Deploy needs a reload [2026-11-28 | medium]"],
      ["fenced line made a heading", facts("## not a heading"), "## not a heading"],
    ];
    for (const [name, condensed, rejected] of cases) expect(untracedMemoryBlocks(original, condensed), name).toEqual([rejected]);
    // Dropping the title moves every section under it
    expect(untracedMemoryBlocks(original, body("## Facts", "## Lessons", "## Preferences"))).toEqual(["## Facts", "## Lessons", "## Preferences"]);
  });
});
