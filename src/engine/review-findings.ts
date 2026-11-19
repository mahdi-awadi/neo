/**
 * Review findings maths (ADR-0115 spec §5, §6 1.9): when two findings are the same, which open findings a later
 * change fixed, the hunk shuffle of the review vote, and the vote itself. Pure: no I/O, no model call.
 */

export interface FindingLike { file?: string; line?: number; text: string; norm?: string; severity?: string }
export interface FindingRow extends FindingLike { id: number; norm: string }
export interface ShareKnobs { lineSlack: number; textJaccard: number }
/** Old-side line ranges (inclusive) per file of a `git diff -U0`; `"deleted"` for a removed file. */
export type Ranges = Map<string, Array<[number, number]> | "deleted">;

/** Lower case; paths, hex ids, numbers and punctuation removed; one space between words. */
export function normaliseFinding(text: string): string {
  return text
    .toLowerCase()
    .replace(/\S*[/\\]\S*|\b[\w-]+\.[a-z]{1,5}(?::\d+)?\b/g, " ")
    .replace(/\b0x[0-9a-f]+\b|\b(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/g, " ")
    .replace(/\d+/g, " ")
    .replace(/[^\p{L}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const normOf = (f: FindingLike): string => f.norm ?? normaliseFinding(f.text);

function jaccard(a: string, b: string): number {
  const x = new Set(a.split(" ").filter(Boolean));
  const y = new Set(b.split(" ").filter(Boolean));
  if (x.size === 0 && y.size === 0) return 0;
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return both / (x.size + y.size - both);
}

/** Same finding: the same file and lines within `lineSlack`; by text overlap when a file or a line is missing. */
export function shares(a: FindingLike, b: FindingLike, k: ShareKnobs): boolean {
  if (a.file !== undefined && b.file !== undefined) {
    if (a.file !== b.file) return false;
    if (a.line !== undefined && b.line !== undefined) return Math.abs(a.line - b.line) <= k.lineSlack;
  }
  return jaccard(normOf(a), normOf(b)) >= k.textJaccard;
}

/** The old-side ranges of a `-U0` diff. A new file has no old side and is left out; a pure insertion at old line
 *  `s` is `[s, s + 1]` (the two lines it sits between). */
export function oldSideRanges(diffU0: string): Ranges {
  const out: Ranges = new Map();
  let oldPath: string | undefined;
  let deleted = false;
  for (const line of diffU0.split("\n")) {
    if (line.startsWith("diff --git ")) { oldPath = undefined; deleted = false; continue; }
    if (line.startsWith("--- ")) {
      const p = line.slice(4).trim();
      oldPath = p === "/dev/null" ? undefined : p.replace(/^a\//, "");
      continue;
    }
    if (line.startsWith("+++ ")) {
      if (line.slice(4).trim() === "/dev/null" && oldPath !== undefined) { out.set(oldPath, "deleted"); deleted = true; }
      continue;
    }
    const m = /^@@ -(\d+)(?:,(\d+))? \+/.exec(line);
    if (m && oldPath !== undefined && !deleted) {
      const start = Number(m[1]);
      const count = m[2] === undefined ? 1 : Number(m[2]);
      const range: [number, number] = count === 0 ? [start, start + 1] : [start, start + count - 1];
      const cur = out.get(oldPath);
      if (cur === "deleted") continue;
      out.set(oldPath, [...(cur ?? []), range]);
    }
  }
  return out;
}

/** What became of each open finding at the next review: re-reported → persisted; else the change touched its
 *  place (a deleted file, a range within `lineSlack`, or any change when it names no line) → fixed; else dropped. */
export function resolveOpen(
  open: FindingRow[], next: FindingLike[], changed: Ranges, k: ShareKnobs,
): Array<{ id: number; status: "fixed" | "persisted" | "dropped" }> {
  return open.map((o) => {
    if (next.some((n) => shares(o, n, k))) return { id: o.id, status: "persisted" as const };
    const r = o.file === undefined ? undefined : changed.get(o.file);
    const touched = r === "deleted" || (r !== undefined && (o.line === undefined || r.some(([from, to]) => o.line! >= from - k.lineSlack && o.line! <= to + k.lineSlack)));
    return { id: o.id, status: touched ? ("fixed" as const) : ("dropped" as const) };
  });
}

// ── The hunk shuffle ───────────────────────────────────────────────────────────────────────────────────

function seedRng(seed: string): () => number {
  let h = 1779033703 ^ seed.length;
  for (let i = 0; i < seed.length; i++) { h = Math.imul(h ^ seed.charCodeAt(i), 3432918353); h = (h << 13) | (h >>> 19); }
  let a = Math.imul(h ^ (h >>> 16), 2246822507) ^ Math.imul(h ^ (h >>> 13), 3266489909);
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled<T>(xs: T[], rnd: () => number): T[] {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j]!, a[i]!]; }
  return a;
}

/** The diff with its file blocks, and the hunks inside each block, in a seeded order. Whole hunks only; every line
 *  is kept. A trailing `[diff cut]` marker stays last. Stable per seed. */
export function permuteHunks(diff: string, seed: string): string {
  const lines = diff.split("\n");
  const tail = lines.length > 0 && /^\[diff cut\]/.test(lines[lines.length - 1]!) ? [lines.pop()!] : [];
  const blocks: string[][] = [];
  const prefix: string[] = [];
  for (const l of lines) {
    if (l.startsWith("diff --git ") || (blocks.length === 0 && l.startsWith("--- "))) blocks.push([l]);
    else if (blocks.length) blocks[blocks.length - 1]!.push(l);
    else prefix.push(l);
  }
  const parsed = blocks.map((b) => {
    const first = b.findIndex((l) => l.startsWith("@@ "));
    if (first < 0) return { head: b, hunks: [] as string[][] };
    const hunks: string[][] = [];
    for (const l of b.slice(first)) { if (l.startsWith("@@ ")) hunks.push([l]); else hunks[hunks.length - 1]!.push(l); }
    return { head: b.slice(0, first), hunks };
  });
  if (parsed.reduce((n, b) => n + b.hunks.length, 0) < 2) return diff;
  const rnd = seedRng(seed);
  const out = [...prefix];
  for (const b of shuffled(parsed, rnd)) out.push(...b.head, ...shuffled(b.hunks, rnd).flat());
  return [...out, ...tail].join("\n");
}

// ── The vote ───────────────────────────────────────────────────────────────────────────────────────────

const SEV = (s?: string): number => (s === "blocker" ? 2 : s === "major" ? 1 : 0);

/** Findings seen in at least `quorum` different passes are kept (the highest severity of the group); the rest are
 *  singletons. A pass never counts twice for one group. */
export function vote(
  passes: FindingLike[][], k: ShareKnobs & { quorum: number },
): { kept: FindingLike[]; singletons: FindingLike[] } {
  const groups: Array<{ members: Array<{ f: FindingLike; pass: number }> }> = [];
  passes.forEach((pass, n) => {
    for (const f of pass) {
      const g = groups.find((x) => !x.members.some((m) => m.pass === n) && shares(x.members[0]!.f, f, k));
      if (g) g.members.push({ f, pass: n }); else groups.push({ members: [{ f, pass: n }] });
    }
  });
  const kept: FindingLike[] = [];
  const singletons: FindingLike[] = [];
  for (const g of groups) {
    const top = g.members.reduce((a, b) => (SEV(b.f.severity) > SEV(a.f.severity) ? b : a)).f;
    if (g.members.length >= k.quorum) kept.push(top); else singletons.push(...g.members.map((m) => m.f));
  }
  return { kept, singletons };
}
