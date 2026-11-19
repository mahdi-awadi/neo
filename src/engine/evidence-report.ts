/**
 * Plan v2 Q.1: evidence in every result. The engine writes what it already knows about a code order — the
 * verifications (commands with exit codes, the kept output tail with the test counts, the review, the captures), the
 * verdict, the run's commits and its spend — as one text the result line links. The worker's own claim is shown as
 * its report, apart from the evidence. Pure: no I/O, no model call. Held-out (private) evidence is never shown, and a
 * line that matches a secret shape is replaced by the pattern's name.
 */
import { basename } from "node:path";
import type { RunTokens } from "./session-runner";
import { findSecret } from "./secret-patterns";
import type { Claim, Evidence, Verification, WorkKind } from "./verdict";

export interface EvidenceFacts {
  project: string;
  orderId: string;
  todoId?: number;
  workKind?: WorkKind;
  mode: "off" | "observe" | "enforce";
  verdict?: { verdict: string; reason: string };
  claim?: Claim;
  /** The order's verifications, oldest first. */
  verifications: Verification[];
  commits: Array<{ sha: string; committedAt: number }>;
  spend: { costUsd?: number; tokens?: RunTokens };
  /** The policy's UI locales; a UI order names a locale with no capture. */
  locales?: string[];
}
export interface EvidenceKnobs { maxChars: number; excerptLines: number }
export interface EvidenceOut { text: string; line: string }

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
const tokensText = (t: RunTokens): string => `input ${t.input}, output ${t.output}, cache read ${t.cacheRead}, cache write ${t.cacheCreation}`;
const shown = (v: Verification): Evidence[] => v.evidence.filter((e) => !e.private);
const localeOf = (name: string): string | undefined => { const p = name.trim().split(/\s+/); return p.length >= 3 ? p[p.length - 2] : undefined; };
const reviewCount = (e: Evidence): number => (e.excerpt ?? "").split("\n").filter((l) => /^\s*- \[/.test(l)).length;

function evidenceLine(e: Evidence): string {
  const parts = [e.ok ? "passed" : "FAILED"];
  if (e.exit !== undefined) parts.push(e.exit === null ? "no exit" : `exit ${e.exit}`);
  if (e.timedOut) parts.push("timed out");
  if (e.durationMs !== undefined) parts.push(`${e.durationMs} ms`);
  if (e.cmd?.length) parts.push(`\`${e.cmd.join(" ")}\``);
  else if (e.note) parts.push(e.note.replace(/\s+/g, " ").trim());
  return `- ${e.kind} ${e.name}: ${parts.join(", ")}`;
}

const indent = (lines: string[]): string[] => lines.map((l) => `    ${l}`);

/** The evidence of a code order: undefined when the order made no commit and was never verified. */
export function buildEvidence(f: EvidenceFacts, k: EvidenceKnobs): EvidenceOut | undefined {
  if (f.commits.length === 0 && f.verifications.length === 0) return undefined;
  const last = f.verifications[f.verifications.length - 1];
  const ev = last ? shown(last) : [];
  const checks = ev.filter((e) => e.kind === "check");
  const reviews = ev.filter((e) => e.kind === "review");
  const captures = ev.filter((e) => e.kind === "capture");
  const wanted = f.workKind === "ui" ? (f.locales ?? []) : [];
  const captured = new Set(captures.map((c) => localeOf(c.name)).filter((x): x is string => !!x));
  const missing = wanted.filter((l) => !captured.has(l));

  // The line.
  const parts: string[] = [];
  if (f.verdict) parts.push(`verdict ${f.verdict.verdict}`);
  if (checks.length) parts.push(`checks ${checks.filter((c) => c.ok).length}/${checks.length} passed`);
  if (reviews.length) {
    const n = reviews.reduce((s, r) => s + (r.ok ? 0 : Math.max(1, reviewCount(r))), 0);
    parts.push(n === 0 ? "review clean" : `review ${plural(n, "finding")}`);
  }
  if (captures.length || missing.length) parts.push(`captures ${captures.length}${missing.length ? ` (missing ${missing.join(", ")})` : ""}`);
  if (f.commits.length) parts.push(plural(f.commits.length, "commit"));
  if (f.spend.costUsd !== undefined && f.spend.costUsd > 0) parts.push(`$${f.spend.costUsd.toFixed(2)}`);
  const line = `evidence: ${parts.join(" · ")}`;

  // The file.
  const out: string[] = [`# Evidence: ${f.project}${f.todoId !== undefined ? `, todo #${f.todoId}` : ""}`];
  out.push(`Order: ${f.orderId} · mode: ${f.mode}${f.workKind ? ` · work kind: ${f.workKind}` : ""}`);
  out.push(f.verdict ? `Verdict: ${f.verdict.verdict} (${f.verdict.reason})` : f.mode === "off" ? "Verdict: none (verification is off)" : "Verdict: not decided yet");
  if (f.commits.length) {
    out.push("", `## Commits (${f.commits.length})`);
    for (const c of f.commits) out.push(`- ${c.sha.slice(0, 12)} ${new Date(c.committedAt).toISOString()}`);
  }
  f.verifications.forEach((v, i) => {
    out.push("", `## Check ${i + 1} (${v.trigger}) at ${v.headSha.slice(0, 12)}: ${v.result} (${v.reason})`);
    for (const e of shown(v)) {
      if (e.kind === "capture") continue;
      out.push(evidenceLine(e));
      const ex = (e.excerpt ?? "").split("\n").filter((l) => l.trim() !== "");
      if (e.kind === "review") out.push(...indent(ex));
      else if (k.excerptLines > 0 && ex.length) out.push(...indent(ex.slice(-k.excerptLines)));
    }
    for (const l of v.findings) out.push(`- lint ${l.rule}: ${l.file}${l.line ? `:${l.line}` : ""}, ${l.detail.replace(/\s+/g, " ").trim()}`);
    if (v.tokens) out.push(`Reviewer tokens: ${tokensText(v.tokens)}`);
  });
  if (captures.length || missing.length) {
    out.push("", "## Captures");
    for (const c of captures) out.push(`- ${c.name}: ${c.ok ? "ok" : "FAILED"}${c.ref ? `, ${basename(c.ref)}` : ""}${c.note ? `, ${c.note}` : ""}`);
    if (missing.length) out.push(`No capture for locale: ${missing.join(", ")}`);
  }
  if (f.claim) {
    out.push("", "## The worker's report (not checked by the engine)", `status: ${f.claim.status}, ${f.claim.summary}`);
    for (const r of f.claim.ran) out.push(`- ran \`${r.cmd}\`: exit ${r.exit}`);
  }
  if (f.spend.costUsd !== undefined || f.spend.tokens) {
    out.push("", "## Spend");
    if (f.spend.costUsd !== undefined) out.push(`Run cost: $${f.spend.costUsd.toFixed(4)}`);
    if (f.spend.tokens) out.push(`Run tokens: ${tokensText(f.spend.tokens)}`);
  }
  let text = out.map((l) => { const hit = findSecret(l); return hit ? `[redacted: a line matches a secret pattern (${hit})]` : l; }).join("\n");
  if (text.length > k.maxChars) text = `${text.slice(0, k.maxChars)}\n[evidence cut at ${k.maxChars} characters]`;
  return { text, line };
}
