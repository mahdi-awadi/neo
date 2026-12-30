// Autonomous runs run in the OS sandbox (plan v2 S.1, ADR-0117). Loops and engine-started (background) dispatches,
// replays and triggered work included, get the Agent SDK's OS sandbox for their shell commands when `sandbox.autonomous`
// is "on": writes only in the run folder, the system temp folder and `extraWritable`; network only to `allowedDomains`.
// The governor still judges every call; the sandbox is the second wall when a rule misses. Interactive operator orders,
// customer work (its own, stricter sandbox, ADR-0093) and Codex runs (ADR-0172) are outside this Claude policy.
// Pure apart from `tmpdir()`; the host check is `sandboxMissing` (customer-session.ts), injected for tests.
import { tmpdir } from "node:os";
import { isAbsolute } from "node:path";
import type { WorkerPathName } from "../config";
import type { WorkClass } from "./budget";
import { osSandbox, sandboxMissing } from "./customer-session";

/** Config `sandbox` (docs/CONFIG.md). */
export interface SandboxCfg {
  /** "on": autonomous runs run in the OS sandbox and refuse to start without it. "off" (default): today's behaviour. */
  autonomous: "off" | "on";
  /** Hosts an autonomous run's shell may reach (`*.example.com` patterns as the SDK takes them). Empty = none. */
  allowedDomains: string[];
  /** Absolute paths an autonomous run's shell may write besides its folder and the system temp folder (a tool cache). */
  extraWritable: string[];
}

export const DEFAULT_SANDBOX_CFG: Readonly<SandboxCfg> = Object.freeze({ autonomous: "off", allowedDomains: [], extraWritable: [] }) as SandboxCfg;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const strList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string" && x.trim() !== "");

/** Read `sandbox`, key by key: a bad value keeps its default and adds one warning. */
export function readSandboxCfg(raw: unknown, warn: (m: string) => void = () => {}): SandboxCfg {
  const r = isObj(raw) ? raw : {};
  const d = DEFAULT_SANDBOX_CFG;
  const out: SandboxCfg = { autonomous: d.autonomous, allowedDomains: [...d.allowedDomains], extraWritable: [...d.extraWritable] };
  if (r.autonomous !== undefined) {
    if (r.autonomous === "on" || r.autonomous === "off") out.autonomous = r.autonomous;
    else warn('config: sandbox.autonomous must be "off" or "on"; using "off"');
  }
  if (r.allowedDomains !== undefined) {
    if (strList(r.allowedDomains)) out.allowedDomains = [...r.allowedDomains];
    else warn("config: sandbox.allowedDomains must be a list of host names; using none");
  }
  if (r.extraWritable !== undefined) {
    if (strList(r.extraWritable) && r.extraWritable.every((p) => isAbsolute(p) && !p.split("/").includes(".."))) out.extraWritable = [...r.extraWritable];
    else warn("config: sandbox.extraWritable must be a list of absolute paths; using none");
  }
  return out;
}

/** True for a run the engine started on its own: a loop (the secretary is one), or a background dispatch (a replay, a
 *  triggered or swept job). Never an interactive operator order, customer work or a Codex run. A table in code, so a
 *  config typo cannot widen it. */
export function inAutonomousScope(i: { path: WorkerPathName; workClass?: WorkClass; customer: boolean; codex: boolean }): boolean {
  if (i.customer || i.codex) return false;
  if (i.path === "loop" || i.path === "secretary") return true;
  return i.path === "dispatch" && i.workClass === "background";
}

/** The text a refused autonomous run reports. */
export const AUTONOMOUS_SANDBOX_REFUSAL = "Not started: autonomous runs need the OS sandbox (sandbox.autonomous is on), and it is not available";

/** Why an autonomous run must not start, or undefined: only when the knob is on and the OS sandbox is missing. */
export function autonomousSandboxRefusal(cfg: SandboxCfg | undefined, check: () => string | undefined = sandboxMissing): string | undefined {
  if (cfg?.autonomous !== "on") return undefined;
  const why = check();
  return why ? `${AUTONOMOUS_SANDBOX_REFUSAL}: ${why}. Install it, or set sandbox.autonomous to "off".` : undefined;
}

/** The SDK `sandbox` option of an autonomous run. `writable` is the run folder (and, for a linked worktree, the git
 *  directories its branch needs); the system temp folder and `cfg.extraWritable` are added. Reads are not limited. */
export function autonomousSandbox(i: { cwd: string; writable: string[]; cfg: SandboxCfg }) {
  const writable = [...new Set([...i.writable, tmpdir(), ...i.cfg.extraWritable])];
  return osSandbox({ writable, allowedDomains: i.cfg.allowedDomains });
}
