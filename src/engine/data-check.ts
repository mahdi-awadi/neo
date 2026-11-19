/**
 * The data kind's engine check (ADR-0121, plan P5 5.4). The worker commits a script, its numbers file and a chart, and
 * writes `.neo/evidence/<run>/data.json`: `{ "run": [program, ...args], "output": "<numbers file>", "chart": "<file>" }`.
 *
 * Neo runs the script twice in the clean verification checkout. Both runs must leave the numbers file exactly equal
 * to the committed one, and the chart must exist (a PNG or an SVG). The script is a worker's command run by the engine,
 * so it follows the acceptance-command rule (ADR-0115): its program must be one of the accepted policy's programs AND
 * the governor must allow it as a worker's shell call. Anything else is blocked, never run.
 */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, normalize, relative, sep } from "node:path";
import type { Evidence } from "./verdict";
import type { EvidenceProducer } from "./verify";
import type { EvidenceStore } from "./verify-producers";
import type { DataKindCfg } from "./work-kinds";

export interface DataManifest { run: string[]; output: string; chart: string }
export const DATA_MANIFEST = "data.json";
const MANIFEST_MAX = 16 * 1024;
const OUTPUT_MAX = 20 * 1024 * 1024;

const relOk = (p: unknown): p is string =>
  typeof p === "string" && p.trim() !== "" && !isAbsolute(p) && !normalize(p).split(sep).includes("..") && !p.includes("\0");

/** The manifest, or the reason it is not one. */
export function parseDataManifest(text: string): DataManifest | string {
  let j: unknown;
  try { j = JSON.parse(text); } catch { return `${DATA_MANIFEST} is not valid JSON`; }
  const r = j as Record<string, unknown> | null;
  if (!r || typeof r !== "object" || Array.isArray(r)) return `${DATA_MANIFEST} is not an object`;
  const run = r.run;
  if (!Array.isArray(run) || run.length === 0 || run.length > 30 || !run.every((x) => typeof x === "string" && x !== "" && !x.includes("\0"))) {
    return `${DATA_MANIFEST}: "run" must be a list of 1 to 30 strings (the program, then its arguments)`;
  }
  if (!relOk(r.output)) return `${DATA_MANIFEST}: "output" must be a path inside the project`;
  if (!relOk(r.chart)) return `${DATA_MANIFEST}: "chart" must be a path inside the project`;
  return { run: run as string[], output: r.output, chart: r.chart };
}

export interface DataDeps {
  cfg: () => DataKindCfg;
  /** The governor's answer for a worker's shell call with this argv in `folder` (the acceptance-command rule). */
  allowed: (folder: string, argv: string[]) => boolean;
  evidenceStore?: EvidenceStore;
}

const ev = (name: string, ok: boolean, note: string, extra: Partial<Evidence> = {}): Evidence => ({ kind: "rerun", name, source: "engine", ok, note, ...extra });

function inside(root: string, rel: string): string | undefined {
  try {
    const real = realpathSync(join(root, rel));
    const r = relative(realpathSync(root), real);
    return r === "" || r.startsWith("..") || isAbsolute(r) ? undefined : real;
  } catch { return undefined; }
}

function readBytes(p: string): Uint8Array | undefined {
  try { return statSync(p).size > OUTPUT_MAX ? undefined : new Uint8Array(readFileSync(p)); } catch { return undefined; }
}

const same = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, k) => x === b[k]);

export function dataProducer(d: DataDeps): EvidenceProducer {
  return async (ctx) => {
    const inbox = ctx.input.evidenceInbox;
    const blocked = (why: string, evidence: Evidence[] = []) => ({ evidence, blocked: `missing evidence: data: ${why}` });
    if (!ctx.worktree) return { evidence: [], unavailable: "data: no worktree" };
    if (!inbox) return blocked("no evidence folder");
    const mf = join(inbox, DATA_MANIFEST);
    let text: string;
    try {
      if (!existsSync(mf)) return blocked(`write ${DATA_MANIFEST} in the evidence folder`);
      if (statSync(mf).size > MANIFEST_MAX) return blocked(`${DATA_MANIFEST} is over ${MANIFEST_MAX} bytes`);
      text = readFileSync(mf, "utf8");
    } catch { return blocked(`${DATA_MANIFEST} cannot be read`); }
    const m = parseDataManifest(text);
    if (typeof m === "string") return blocked(m);
    const programs = ctx.policy?.programs;
    if (!programs) return blocked("the project has no accepted checks policy, so Neo runs no script (accept .neo/checks.json with its programs)");
    if (!programs.includes(m.run[0]!)) return blocked(`program "${m.run[0]}" is not one of the policy's programs`);
    if (!d.allowed(ctx.worktree, m.run)) return blocked("the governor does not allow this command");
    const committed = inside(ctx.worktree, m.output);
    const before = committed ? readBytes(committed) : undefined;
    if (!before) return { evidence: [ev("numbers", false, `${m.output} is not committed`)] };
    const cfg = d.cfg();
    const evidence: Evidence[] = [];
    const outs: Uint8Array[] = [];
    for (const n of [1, 2]) {
      const { ev: e } = await ctx.execOut("rerun", `run ${n}`, m.run, cfg.runTimeoutMs);
      evidence.push(e);
      if (e.note?.startsWith("unavailable:") || e.note?.startsWith("skipped:")) return { evidence };
      if (!e.ok) return { evidence };
      const p = inside(ctx.worktree, m.output);
      const got = p ? readBytes(p) : undefined;
      if (!got) { evidence.push(ev("numbers", false, `run ${n} left no ${m.output}`)); return { evidence }; }
      outs.push(got);
    }
    const stable = same(outs[0]!, outs[1]!);
    const matches = stable && same(outs[0]!, before);
    evidence.push(ev("numbers", matches,
      !stable ? `${m.output} differs between the two runs: the numbers are not reproducible`
        : !matches ? `${m.output} differs from the committed file: commit what the script makes`
          : `${m.output} is the same in both runs and equals the committed file`));
    const chart = inside(ctx.worktree, m.chart);
    const bytes = chart ? readBytes(chart) : undefined;
    const png = !!bytes && bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
    const svg = !!bytes && /<svg[\s>]/i.test(new TextDecoder().decode(bytes.slice(0, 4096)));
    let ref: Partial<Evidence> = {};
    if (chart && (png || svg) && d.evidenceStore) { const put = d.evidenceStore.put(ctx.input.orderId, chart); if (!("error" in put)) ref = { ref: put.ref, sha256: put.sha256 }; }
    evidence.push(ev("chart", png || svg, png || svg ? `${m.chart} exists (${png ? "PNG" : "SVG"})` : `${m.chart} is missing or not a PNG or SVG`, ref));
    return { evidence };
  };
}
