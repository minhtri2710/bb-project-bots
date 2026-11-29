export type MemoryConfidence = "high" | "medium" | "low";
export type DecayBucket = "fresh" | "soft-stale" | "hard-stale" | "prune-candidate" | "untagged";

export type AnalyzedMemoryEntry = {
  section: string;
  text: string;
  date: string | null;
  confidence: MemoryConfidence | null;
  ageDays: number | null;
  bucket: DecayBucket;
};

export type MemoryDecayReport = {
  entries: AnalyzedMemoryEntry[];
  counts: Record<DecayBucket, number>;
  staleCount: number;
};

const TAG_REGEX = /\s*\[(\d{4}-\d{2}-\d{2})(?:\s*\|\s*(high|medium|low))?\]\s*$/i;

export function todayIsoDate(now: number = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

export function stripMemoryTag(line: string): string {
  return line.replace(TAG_REGEX, "").trim();
}

export function formatMemoryTag(confidence: MemoryConfidence = "high", now: number = Date.now()): string {
  return `[${todayIsoDate(now)} | ${confidence}]`;
}

export function ensureMemoryTag(text: string, confidence: MemoryConfidence = "high", now: number = Date.now()): string {
  const trimmed = text.trim();
  if (TAG_REGEX.test(trimmed)) return trimmed;
  return `${trimmed} ${formatMemoryTag(confidence, now)}`;
}

function classifyAge(days: number): DecayBucket {
  if (days <= 14) return "fresh";
  if (days <= 45) return "soft-stale";
  if (days <= 90) return "hard-stale";
  return "prune-candidate";
}

export function analyzeMemoryDecay(memory: string, now: number = Date.now()): MemoryDecayReport {
  const entries: AnalyzedMemoryEntry[] = [];
  const counts: Record<DecayBucket, number> = {
    fresh: 0,
    "soft-stale": 0,
    "hard-stale": 0,
    "prune-candidate": 0,
    untagged: 0,
  };

  let currentSection = "General";
  for (const rawLine of memory.replace(/\r\n/g, "\n").split("\n")) {
    const heading = rawLine.match(/^##\s+(.+)$/);
    if (heading) {
      currentSection = heading[1]!.trim();
      continue;
    }
    const bullet = rawLine.match(/^\s*[-*]\s+(.+)$/);
    if (!bullet) continue;
    const content = bullet[1]!.trim();
    const tagMatch = content.match(TAG_REGEX);
    if (!tagMatch) {
      counts.untagged++;
      entries.push({
        section: currentSection,
        text: content,
        date: null,
        confidence: null,
        ageDays: null,
        bucket: "untagged",
      });
      continue;
    }
    const dateStr = tagMatch[1]!;
    const conf = (tagMatch[2]?.toLowerCase() as MemoryConfidence | undefined) ?? "medium";
    const parsed = Date.parse(`${dateStr}T00:00:00Z`);
    const ageDays = Number.isFinite(parsed) ? Math.max(0, Math.floor((now - parsed) / 86_400_000)) : null;
    const bucket: DecayBucket = ageDays === null ? "untagged" : classifyAge(ageDays);
    counts[bucket]++;
    entries.push({
      section: currentSection,
      text: stripMemoryTag(content),
      date: dateStr,
      confidence: conf,
      ageDays,
      bucket,
    });
  }

  const staleCount = counts["soft-stale"] + counts["hard-stale"] + counts["prune-candidate"];
  return { entries, counts, staleCount };
}

export function formatDecaySummary(report: MemoryDecayReport): string {
  if (report.entries.length === 0) return "Memory is currently empty.";
  const parts: string[] = [];
  if (report.counts.fresh) parts.push(`${report.counts.fresh} fresh`);
  if (report.counts["soft-stale"]) parts.push(`${report.counts["soft-stale"]} soft-stale (15–45d)`);
  if (report.counts["hard-stale"]) parts.push(`${report.counts["hard-stale"]} hard-stale (45–90d)`);
  if (report.counts["prune-candidate"]) parts.push(`${report.counts["prune-candidate"]} prune-candidate (>90d)`);
  if (report.counts.untagged) parts.push(`${report.counts.untagged} untagged`);
  return `Memory health: ${parts.join(", ")}.`;
}

// The blocks of a memory body, each with the headings it sits under. A block is a heading, a list item or
// paragraph with every line that continues it (indented lines and sub-items, also after a blank line, and
// unindented paragraph lines), or a fenced code block.
function memoryBlocks(body: string): Array<{ key: string; text: string }> {
  const blocks: Array<{ key: string; text: string; open: boolean }> = [];
  const path: Array<{ line: string; level: number }> = [];
  let fence: { char: string; length: number; own: boolean } | null = null;
  let blank = false;
  const lines = body.normalize("NFC").replace(/\r\n/g, "\n").split("\n").map((raw) => raw.trimEnd());
  const closes = (line: string, f: { char: string; length: number }) => {
    const close = line.match(/^\s*(`{3,}|~{3,})\s*$/);
    return close !== null && close[1]![0] === f.char && close[1]!.length >= f.length;
  };
  for (const [index, line] of lines.entries()) {
    const last = blocks.at(-1);
    if (fence) {
      last!.text += `\n${line}`;
      if (closes(line, fence)) {
        // A fence that opened its own block ends it; one inside an entry leaves the entry open.
        if (fence.own) last!.open = false;
        fence = null;
      }
      continue;
    }
    if (!line) {
      blank = true;
      continue;
    }
    // After a blank line only an indented line still continues the block above.
    if (last?.open && blank && !/^\s/.test(line)) last.open = false;
    const joiner = blank ? "\n\n" : "\n";
    blank = false;
    const level = line.match(/^(#{1,6})\s/)?.[1]!.length ?? 0;
    if (level > 0) {
      while (path.length > 0 && path.at(-1)!.level >= level) path.pop();
      path.push({ line, level });
      blocks.push({ key: path.map((h) => h.line).join("\n"), text: line, open: false });
      continue;
    }
    // A fence opens with three or more backticks (no backtick after them) or tildes, and must close: an
    // unclosed one stays a plain line, so it cannot swallow the headings after it.
    const opener = line.match(/^\s*(`{3,}(?=[^`]*$)|~{3,})/);
    const open =
      opener && lines.slice(index + 1).some((next) => closes(next, { char: opener[1]![0]!, length: opener[1]!.length }))
        ? opener
        : null;
    const starts = /^(?:[-*+]|\d+[.)])\s/.test(line) || (open !== null && !/^\s/.test(line));
    // Indented sub-items match no list start at column 0, so they continue their parent too.
    const continues = last?.open === true && !starts;
    if (continues) last.text += `${joiner}${line}`;
    else blocks.push({ key: path.map((h) => h.line).join("\n"), text: line, open: true });
    if (open) fence = { char: open[1]![0]!, length: open[1]!.length, own: !continues };
  }
  return blocks.map(({ key, text }) => ({ key, text }));
}

// Blocks of a condensed memory body that are not original blocks kept as they were. A compaction may only
// drop whole blocks: every block it keeps must be an original one, word for word, in the original order,
// under the same headings. So nothing is added, reworded, merged, moved, or cut from the entry it qualifies.
export function untracedMemoryBlocks(original: string, condensed: string): string[] {
  const source = memoryBlocks(original);
  let at = 0;
  return memoryBlocks(condensed)
    .filter((block) => {
      const found = source.findIndex((b, i) => i >= at && b.key === block.key && b.text === block.text);
      if (found === -1) return true;
      at = found + 1;
      return false;
    })
    .map(({ text }) => text);
}
