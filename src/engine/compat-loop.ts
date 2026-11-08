// WCCA W6 T20 (ADR-0103, spec §7.9): the `compat-matrix` built-in loop. A zero-token gate: for every API with a provider, in every
// environment where the provider and a consumer both have a live version, it runs the cell (the consumer at its live commit against
// the provider's live contract) through the verify hub, at most `matrix.maxCellsPerRun` new runs (a cached cell is free).
//  - fail      -> one `compat_broken` item per (API, consumer, environment), on the consumer (needs-you);
//  - unchecked -> one `compat_unchecked` item (housekeeping);
//  - pass      -> both items of that cell resolve.
// Fail closed: `unavailable`, an unknown live version, a cell over the cap and a faulting seam change nothing (an item stays open);
// a cell that was not answered never resolves anything. The loop touches only its two kinds of the `changeset` source.
import { liveShaOf, contractAt, contractText, type LiveEnv } from "./changeset-runner";
import type { ApiEntry } from "./catalog";
import type { ContractText } from "./contracts";
import { ENVIRONMENTS, type Environment } from "./deploy-types";
import type { AttentionDraft, Ledger } from "./ledger";
import { liveDrafts, reconcile } from "./attention";
import type { BuiltinGateArgs, GateCtx } from "./loop-gate";
import type { GateResult } from "./loop-types";
import type { LoopDef } from "./loops";
import type { ProjectGraph } from "./project-graph";
import type { CellInput } from "./verify";
import type { ContractsCfg } from "./verify-cfg";
import type { CellResult, VerifyHub } from "./verify-hub";

export const COMPAT_SOURCE = "changeset" as const;
export const COMPAT_KINDS = ["compat_broken", "compat_unchecked"] as const;
export const COMPAT_RUN_EVENT = "compat_matrix_run";

/** What the gate reads: the graph, the cap, the live commits, the provider's contract and the cell runner. */
export interface CompatLoopSeam {
  graph(): ProjectGraph;
  maxCellsPerRun(): number;
  /** `verify.contracts.matrix.enabled`; absent means on. Off: the gate runs nothing. */
  enabled?(): boolean;
  liveSha(project: string, folder: string, env: Environment): Promise<{ sha: string } | "na" | "unknown">;
  /** The provider's contract file at its live commit; undefined when it cannot be read (the cell is then not run). */
  contract(api: string, provider: { project: string; folder: string; api: ApiEntry }, sha: string): Promise<ContractText | undefined>;
  verifyCell(i: CellInput): Promise<CellResult>;
}

export interface CompatLoopSeamDeps extends LiveEnv {
  hub: Pick<VerifyHub, "verifyCell">;
  contracts: () => ContractsCfg;
}

/** The real seam, from the same pieces `/compat <api> check` uses (`compatChecker` in changeset-boot.ts). */
export function compatLoopSeam(d: CompatLoopSeamDeps): CompatLoopSeam {
  return {
    graph: () => d.registry.graph(),
    maxCellsPerRun: () => d.contracts().matrix.maxCellsPerRun,
    enabled: () => d.contracts().matrix.enabled,
    liveSha: (project, folder, env) => liveShaOf(d, project, folder, env),
    async contract(api, provider, sha) {
      const text = await contractAt(d.git, provider.folder, sha, provider.api.contract, d.contracts().maxFileBytes);
      return text === undefined ? undefined : contractText(api, provider.api.type, provider.project, sha, provider.api.contract, text);
    },
    verifyCell: (i) => d.hub.verifyCell(i),
  };
}

type Mine = (typeof COMPAT_KINDS)[number];
interface Outcome { project: string; folder: string; api: string; env: Environment; result: "pass" | "fail" | "unchecked"; from: string; provider: string; to: string }

const short = (sha: string): string => sha.slice(0, 7);
const keyOf = (api: string, env: Environment): string => `${api}:${env}`;
const isMine = (kind: string): kind is Mine => (COMPAT_KINDS as readonly string[]).includes(kind);

function draftOf(o: Outcome): AttentionDraft | undefined {
  if (o.result === "pass") return undefined;
  const base = { project: o.project, folder: o.folder, source: COMPAT_SOURCE, key: keyOf(o.api, o.env) };
  if (o.result === "fail") {
    return { ...base, kind: "compat_broken", title: `${o.project} does not work with ${o.api} in ${o.env}`, severity: "high",
      facts: { project: o.project, from: o.from, name: o.api, others: o.provider, to: o.to, env: o.env } };
  }
  return { ...base, kind: "compat_unchecked", title: `${o.project} has no contract check for ${o.api} in ${o.env}`, severity: "low",
    facts: { project: o.project, name: o.api, env: o.env } };
}

const lineOf = (d: AttentionDraft): string => `- ${d.kind} · ${d.project} · ${d.title}`;

interface Sweep { outcomes: Outcome[]; ran: number; left: number; unanswered: number }

async function sweep(seam: CompatLoopSeam): Promise<Sweep> {
  const graph = seam.graph();
  const max = seam.maxCellsPerRun();
  const out: Sweep = { outcomes: [], ran: 0, left: 0, unanswered: 0 };
  for (const provider of graph.projects()) {
    const pEntry = graph.entry(provider);
    if (!pEntry) continue;
    for (const api of pEntry.entry.provides) {
      const prov = graph.providerOf(api.name);
      if (!prov || prov.project !== provider) continue; // a name two projects claim has no provider
      for (const env of ENVIRONMENTS) {
        const pl = await seam.liveSha(provider, pEntry.folder, env);
        if (pl === "na") continue;
        const consumers = graph.consumersOf(api.name);
        if (pl === "unknown") { out.unanswered += consumers.length; continue; }
        let contract: ContractText | undefined;
        for (const consumer of consumers) {
          const folder = graph.entry(consumer)?.folder;
          if (!folder) continue;
          const cl = await seam.liveSha(consumer, folder, env);
          if (cl === "na") continue;
          if (cl === "unknown") { out.unanswered++; continue; }
          if (out.ran >= max) { out.left++; continue; }
          contract ??= await seam.contract(api.name, { project: provider, folder: pEntry.folder, api: prov.api }, pl.sha);
          if (!contract) { out.unanswered++; continue; }
          const r = await seam.verifyCell({ consumer, folder, sha: cl.sha, api: api.name, env, contract });
          if (!r.cached) out.ran++;
          if (r.result === "pass" || r.result === "fail" || r.result === "unchecked") {
            out.outcomes.push({ project: consumer, folder, api: api.name, env, result: r.result, from: short(cl.sha), provider, to: short(pl.sha) });
          } else out.unanswered++; // unavailable: not a pass, not a finding
        }
      }
    }
  }
  return out;
}

type AttentionLedger = Pick<Ledger, "attentionRows" | "transaction" | "recordEvent" | "updateAttention" | "insertAttention">;
function attentionLedger(l: BuiltinGateArgs["ledger"]): Ledger | undefined {
  const x = l as Partial<AttentionLedger> | undefined;
  return x && typeof x.attentionRows === "function" && typeof x.transaction === "function" && typeof x.recordEvent === "function" ? (l as unknown as Ledger) : undefined;
}

/** Reconcile each consumer project that got an answer: its other change-set items and every cell that was not answered are carried as
 *  they are; only the answered cells of the two compat kinds open, refresh or resolve. */
function apply(ledger: Ledger, outcomes: readonly Outcome[], now: number): void {
  const byProject = new Map<string, Outcome[]>();
  for (const o of outcomes) byProject.set(o.project, [...(byProject.get(o.project) ?? []), o]);
  for (const [project, list] of byProject) {
    const answered = new Set(list.map((o) => keyOf(o.api, o.env)));
    const kinds = new Set(ledger.attentionRows(project, COMPAT_SOURCE).map((r) => r.kind));
    const carried = liveDrafts(ledger, COMPAT_SOURCE, kinds, project).filter((d) => !(isMine(d.kind) && answered.has(d.key)));
    const fresh = list.map(draftOf).filter((d): d is AttentionDraft => d !== undefined);
    reconcile(ledger, COMPAT_SOURCE, project, [...carried, ...fresh], now);
  }
}

/** The `compat-matrix` gate. It never fires a worker: outside observe the answer is a skip with the counts; in observe it lists what it
 *  would raise and raises nothing. A fault is a gate error and changes nothing. */
export async function compatMatrixGate(_loop: LoopDef, ctx: GateCtx, d: BuiltinGateArgs): Promise<GateResult> {
  const seam = d.compat;
  if (!seam) return { fire: false, error: true, detail: "built-in gate not available: compat-matrix (no compat seam)" };
  const ledger = attentionLedger(d.ledger);
  if (!ctx.observe && !ledger) return { fire: false, error: true, detail: "built-in gate not available: compat-matrix (no ledger)" };
  if (seam.enabled && !seam.enabled()) return { fire: false, detail: "compat-matrix: the matrix is off (verify.contracts.matrix.enabled is false)" };
  try {
    const s = await sweep(seam);
    const drafts = s.outcomes.map(draftOf).filter((x): x is AttentionDraft => x !== undefined);
    const tally = `${s.outcomes.length} cells answered, ${s.ran} run, ${s.left} left for the next run, ${s.unanswered} unavailable or unknown`;
    if (ctx.observe) {
      return { fire: true, context: [`observe: ${drafts.length} compat items would be raised (nothing raised). ${tally}.`, ...drafts.map(lineOf)].join("\n") };
    }
    const now = (d.now ?? Date.now)();
    apply(ledger!, s.outcomes, now);
    try { ledger!.recordEvent(COMPAT_RUN_EVENT, { data: { ran: s.ran, left: s.left, unanswered: s.unanswered, broken: drafts.filter((x) => x.kind === "compat_broken").length }, at: now }); } catch { /* the trail is best effort */ }
    return { fire: false, detail: `${drafts.length} findings; ${tally}` };
  } catch (e) {
    return { fire: false, error: true, detail: `compat-matrix: ${e instanceof Error ? e.message : String(e)}` };
  }
}
