// Deterministic tool policy: allow a known-safe set, path-fence writes, escalate everything
// else to a human. Default-ESCALATE: a tool this file doesn't recognize asks the operator.
// This is half of the "AI orders, engine governs" boundary (the other half is the provider
// firewall). Wired into the SDK twice, through this ONE function: a PreToolUse hook (runs before a
// project's settings allow rules; ADR-0006) and the `canUseTool` callback. Autonomous paths (loops,
// customer-driven briefs) auto-deny escalations, so for them default-escalate = default-deny.
import { isForkCall } from "./fork-call";
import { fileWait } from "./file-wait";
import { closeSync, constants, openSync, readFileSync, readSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Verdict } from "../types";
import { workspaceToolAllowed, type WorkspaceTransportBinding } from "./main-workspace-profile";
import { GIT_WRITE, gitCall, realish, walkBash, writeTargets } from "./bash-walk";
import { bisectCall, inlineBisectOracles, lintOracle } from "./bisect-guard";
import { publicationAction, type PublicationAction } from "./github-actions-policy";
import type { CauseGateCtx } from "./cause";
import { DEFAULT_INSTRUCTION_FILES_CFG, instructionVerdict, skillInstallVerdict, type InstructionFilesCfg, type InstructionGuard } from "./instruction-files";
import { laneVerdict, type SessionLane } from "./lanes";
import { policyHit, type CompiledPolicy, type PolicyHit } from "./policy";
import { matchesAny } from "./verify-profile";
import { writeItemsOf } from "./write-paths";

/** Every publication action: a compile error here when `PublicationAction` gains a member, so the split below stays whole. */
const PUBLICATION_ACTIONS: Record<PublicationAction, true> = {
  "git push": true, "git merge": true, "remote merge": true, "GitHub Actions launch/rerun": true, "image/artifact publication": true,
  "deployment/CI-CD": true, "remote release configuration": true, "GitHub write": true,
};

/** The sentence of a publication escalation (ADR-0081): what the operator reads before the command. */
function publicationSentence(action: PublicationAction): string {
  return `${action} needs fresh explicit operator approval for this action and downstream CI/CD effects; the 2026-11-03 policy supersedes prior standing publication/deploy permissions. Local edits/tests/commits remain allowed.${action === "GitHub write" ? " Opening, updating or commenting on a PR or issue can start GitHub workflows." : ""}`;
}

/** The reason of a publication escalation: the sentence, a space, the command. The ONE builder (ADR-0102). */
export function publicationReason(action: PublicationAction, command: string): string {
  return `${publicationSentence(action)} ${command}`;
}

/** Splits a reason built by `publicationReason` back into its sentence and its command; undefined for any other reason.
 *  The console shows the command as a code block beside the sentence. */
export function splitPublicationReason(reason: string): { sentence: string; command: string } | undefined {
  for (const action of Object.keys(PUBLICATION_ACTIONS) as PublicationAction[]) {
    const sentence = publicationSentence(action);
    if (reason.startsWith(`${sentence} `) && reason.length > sentence.length + 1) return { sentence, command: reason.slice(sentence.length + 1) };
  }
  return undefined;
}

/** `governor.outOfFolderWrites`: the operator's standing answer to an out-of-folder file write
 *  (ADR-0012). "allow" = no escalation; "ask" = a fence escalation (ADR-0011). */
export type OutOfFolderWrites = "allow" | "ask";

/** The `governor` config block. See docs/CONFIG.md. */
export interface GovernorCfg {
  /** OPERATOR ORDER (2026-10-06): "allow" — writes outside the project folder never ask, for any
   *  project. Own work only: customer-sourced work and ingress keep the fence. */
  outOfFolderWrites: OutOfFolderWrites;
  /** Re-notify the operator about a still-pending approval this often (ms). 0 = never. */
  approvalRemindMs: number;
  /** Deny a pending approval nobody answered after this long (ms), so a run never waits forever.
   *  0 = wait for the operator. */
  approvalTimeoutMs: number;
  /** Instruction and memory files are write-protected on autonomous paths (ADR-0094). */
  instructionFiles?: InstructionFilesCfg;
}

export const DEFAULT_GOVERNOR_CFG: GovernorCfg = {
  outOfFolderWrites: "allow",
  approvalRemindMs: 30 * 60 * 1000,
  approvalTimeoutMs: 2 * 60 * 60 * 1000,
  instructionFiles: DEFAULT_INSTRUCTION_FILES_CFG,
};

/** The project fence (ADR-0031): a dispatched or loop worker — and its helper agents, whose calls
 *  re-enter the same hook — writes only in its own project. `root` is the work root whose top-level
 *  folders are projects (/home); `allow` lists engine folders under it any worker may write
 *  (Neo's handoff notes). */
export interface ProjectFence {
  root: string;
  allow?: string[];
}

/** Per-session context the governor judges against (the worker's project folder = SDK cwd). */
export interface GovernorCtx {
  /** A sealed main profile; no unknown/native/foreign tool may escalate out of it. */
  mainWorkspace?: WorkspaceTransportBinding;
  folder: string;
  /** Absent or anything but "allow" = "ask" (fails closed). */
  outOfFolderWrites?: OutOfFolderWrites;
  /** Set for dispatch and loop workers; absent = no cross-project check (operator sessions). */
  projectFence?: ProjectFence;
  /** A side-lane session (ADR-0057): its kind's rules are checked first and a breach is DENIED. */
  lane?: SessionLane;
  /** Where an `mcp__*` tool's server came from (the SDK's `mcpServer.source`): `sdk` = an in-process
   *  server Neo registered. Absent on non-MCP tools and on CLIs that predate the field. */
  mcpSource?: string;
  /** Set for a bug-flow dispatch (ADR-0086); the rule is T14's. */
  causeGate?: CauseGateCtx;
  /** The folder the worker's shell is in for this call (ADR-0092), absolute. Relative paths and `cd`s start here;
   *  the fence still judges them against `folder`. Absent = the project folder, as before. */
  shellFolder?: string;
  /** Set on an autonomous path (ADR-0094): writes to an instruction file are denied or asked. Absent = an operator path. */
  instructionFiles?: InstructionGuard;
  /** Plan P2 2.3: refuse a `fork` helper (it copies the whole conversation). Config `subagents.denyForks`. */
  denyForks?: boolean;
  /** ADR-0121: a research-kind order may fetch web pages (WebFetch) without a card. Absent = the default escalation. */
  webFetch?: boolean;
  /** ADR-0121: a browser-kind order: the browser's read and input tools are allowed, a publish, pay or send asks. */
  browserTask?: boolean;
}

/** Why a `fork` helper is refused on a worker path (plan P2 2.3). */
export const FORK_DENY =
  "Neo refuses a `fork` helper on worker runs: it copies this whole conversation into the helper. Start a fresh helper " +
  "instead, with a short brief (the facts, the paths, the output format): a named subagent for its kind of work, or a " +
  "general one.";

/** The one choice of where a call's relative paths start: the shell's folder, else the project folder. */
function startOf(ctx: GovernorCtx): string {
  // The shell folder is the logical path the CLI reports: through a symlink, `..` goes to the link target's parent.
  return ctx.shellFolder ? realish(ctx.shellFolder) : ctx.folder;
}

/** The OTHER project root `target` lies in (e.g. "/home/eticket-v3"), or undefined when it is in the
 *  session's own project, outside the work root, or in an allowed engine folder. */
export function foreignProject(target: string, folder: string, fence: ProjectFence): string | undefined {
  try {
    const root = resolve(fence.root);
    const t = realish(resolve(resolve(folder), target));
    if (!t.startsWith(root + sep)) return undefined;
    if ((fence.allow ?? []).some((a) => t === resolve(a) || t.startsWith(resolve(a) + sep))) return undefined;
    const top = (p: string) => p.slice(root.length + 1).split(sep)[0] ?? "";
    const own = realish(resolve(folder));
    if (own.startsWith(root + sep) && top(own) === top(t)) return undefined;
    const other = root + sep + top(t);
    // A sibling git worktree of the session's own repository is its own project.
    if (own.startsWith(root + sep) && worktreeOf(other, root + sep + top(own))) return undefined;
    return other;
  } catch {
    return undefined;
  }
}

/** True when `dir` is a git worktree of the repository at `repo`: its `.git` FILE points into
 *  `<repo>/.git/worktrees/`. Pure file reads — no git process. */
function worktreeOf(dir: string, repo: string): boolean {
  try {
    const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(join(dir, ".git"), "utf8"));
    return !!m && resolve(dir, m[1]!.trim()).startsWith(join(realish(repo), ".git", "worktrees") + sep);
  } catch {
    return false;
  }
}

const CROSS = (dir: string) =>
  `write into another project (${dir}). Stay in your own project; send work for another project there with the \`project_notes\` tool.`;

/** The other project a shell command writes into, or undefined (ADR-0031). Defense in depth: it reads
 *  the usual shapes (git -C / cd + git, --git-dir/--work-tree, redirections, cp/mv/tee/mkdir/sed -i)
 *  through the shared shell reader (bash-walk.ts). */
function bashForeignWrite(command: string, start: string, folder: string, fence: ProjectFence): string | undefined {
  return walkBash(command, start, (seg) => {
    // Resolved against the shell's current folder, judged against the SESSION's own project.
    const at = (p: string) => foreignProject(resolve(resolve(seg.cwd), p), folder, fence);
    for (const r of seg.redirects) {
      const hit = at(r);
      if (hit) return hit;
    }
    const git = gitCall(seg);
    if (git) return GIT_WRITE.test(git.sub) ? at(git.repo) : undefined;
    for (const p of writeTargets(seg)) {
      const hit = at(p);
      if (hit) return hit;
    }
    return undefined;
  });
}

/** Risky bash patterns that must never auto-run — they escalate to Neo. Defense-in-depth
 *  only (a keyword regex is bypassable); the real guards are the path fence + default-escalate. */
export const RISKY_BASH =
  /\b(rm|deploy|git\s+push|force|curl|wget|sudo|prod(uction)?|drop\s+table|shutdown|reboot|chmod\s+-R|dd|mkfs|p?kill|npm\s+publish|gh\s+pr\s+merge|ssh|scp|truncate)\b|\bfind\b.*?\s-delete\b/is;

/** Tools that are always safe to auto-allow (read-only / local bookkeeping). `Task`/`Agent`
 *  are safe because subagent tool calls re-enter canUseTool and are governed individually. */
export const SAFE_TOOLS = new Set([
  "Read",
  "Glob",
  "Grep",
  "TodoWrite",
  "NotebookRead",
  "ListMcpResources",
  "WebSearch",
  "Task",
  "Agent",
]);

/** Tools that write files — allowed inside the session's project folder; outside it, per
 *  `outOfFolderWrites`. */
const FENCED_TOOLS = new Set(["Write", "Edit", "NotebookEdit"]);

/** True iff `filePath` (absolute or folder-relative) resolves inside `folder`. Fails closed. */
function insideFolder(filePath: string, folder: string): boolean {
  if (!filePath || !folder) return false;
  try {
    const base = resolve(folder);
    const target = resolve(base, filePath);
    return target === base || target.startsWith(base + sep);
  } catch {
    return false;
  }
}

/** Why a worker is refused a sealed root: the live project folder during a golden replay (ADR-0114 §7). */
export const SEALED_DENY = "This folder is sealed for the replay: only the clone you were started in may be used.";

/** Why a worker is refused the held-out suite folder (ADR-0085 §9.6). */
export const HELD_OUT_DENY = "The held-out suite is engine-only: workers may not read or write it.";

let heldOutRoots: string[] = [];

/** Set the held-out suite roots (the daemon calls this at boot). Each is resolved with `realish`; an empty
 *  root is dropped (it would match everything). No roots = the fence is inert. */
export function setHeldOutRoots(roots: string[]): void {
  heldOutRoots = roots.filter((r) => r.trim() !== "").map((r) => realish(resolve(r)));
}

/** True when `p` (resolved against `base`) lies at or under one of `roots` (already resolved with `realish`). */
function underRoots(p: string, base: string, roots: readonly string[]): boolean {
  const t = realish(resolve(resolve(base), p));
  return roots.some((r) => t === r || t.startsWith(r + sep));
}

/** True when this tool call reaches the held-out suite folder: a file tool's path, or any path-like word,
 *  redirect or current folder of a Bash segment (through the shared shell reader). Inert with no roots.
 *  Tool level only (ADR-0085): code that reads the folder indirectly is not caught. Fails closed. */
export function heldOutHit(tool: string, input: Record<string, unknown>, folder: string): boolean {
  return rootsHit(tool, input, folder, heldOutRoots);
}

/** The shared path walk behind `heldOutHit` and the sealed-root check (ADR-0114): true when the call reaches any of
 *  `roots`. Inert with no roots; fails closed. */
export function rootsHit(tool: string, input: Record<string, unknown>, folder: string, roots: readonly string[]): boolean {
  if (roots.length === 0) return false;
  const underHeldOut = (p: string, base: string): boolean => underRoots(p, base, roots);
  const str = (k: string) => (typeof input[k] === "string" ? (input[k] as string) : "");
  try {
    switch (tool) {
      case "Read":
      case "Write":
      case "Edit":
      case "MultiEdit":
        return !!str("file_path") && underHeldOut(str("file_path"), folder);
      case "NotebookRead":
      case "NotebookEdit":
        return !!(str("notebook_path") || str("file_path")) && underHeldOut(str("notebook_path") || str("file_path"), folder);
      case "Glob": {
        // No `path` searches the start folder (the shell's, ADR-0092); a relative pattern is joined to the search root.
        const root = str("path") || ".";
        const pattern = str("pattern");
        return underHeldOut(root, folder) || (pattern !== "" && underHeldOut(isAbsolute(pattern) ? pattern : join(root, pattern), folder));
      }
      case "Grep": {
        const root = str("path") || ".";
        const glob = str("glob");
        return underHeldOut(root, folder) || (glob !== "" && underHeldOut(isAbsolute(glob) ? glob : join(root, glob), folder));
      }
      case "Bash":
        return (
          walkBash(str("command"), folder, (seg) => {
            if (underHeldOut(seg.cwd, folder)) return true;
            if (seg.redirects.some((r) => underHeldOut(r, seg.cwd))) return true;
            for (const w of seg.words) {
              const word = w.replace(/^--[\w-]+=/, "");
              if (word && underHeldOut(word, seg.cwd)) return true; // every word: a bare name resolves under the root only if it names it
            }
            return undefined;
          }) === true
        );
      default:
        return false;
    }
  } catch {
    return true;
  }
}

// ---- The bisect guard (W2 spec 3.7, 2.11; ADR-0086) ----

export interface BisectGuard {
  enabled: boolean;
  oracleMaxBytes: number;
  /** Told of every refusal (the daemon records `bisect_refused`). A throw is ignored. */
  onRefuse?: (finding: string, cwd: string) => void;
}

let bisectGuard: BisectGuard | undefined;

/** Turn the bisect guard on or off (the daemon calls this at boot). No argument = off. */
export function setBisectGuard(g?: BisectGuard): void {
  bisectGuard = g;
}

/** "main" when the first folder at or above `from` that holds `.git` has a `.git` directory, "linked"
 *  for a `.git` file (a linked worktree), undefined when there is none. */
function worktreeKind(from: string): "main" | "linked" | undefined {
  let dir = resolve(from);
  for (;;) {
    try {
      return statSync(join(dir, ".git")).isDirectory() ? "main" : "linked";
    } catch {
      /* no .git here: look higher */
    }
    const up = dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}

/** The oracle file's text, read at most `max + 1` bytes; undefined when it cannot be read. */
export function readOracle(path: string, max: number): string | undefined {
  let fd: number | undefined;
  try {
    // Only a regular file: a FIFO or device would block the daemon's only thread on open or read.
    if (!statSync(path).isFile()) return undefined;
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const buf = Buffer.alloc(max + 1);
    return buf.subarray(0, readSync(fd, buf, 0, max + 1, 0)).toString("utf8");
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const BISECT_WORKTREE = "run bisect in a separate worktree: git worktree add --detach <path> <bad>";

/** A deny reason when this shell command breaks the bisect guard; undefined otherwise. Fails closed. */
function bisectDeny(command: string, folder: string, guard: BisectGuard): string | undefined {
  const refuse = (finding: string, cwd: string, reason: string): string => {
    try {
      guard.onRefuse?.(finding, cwd);
    } catch {
      /* an observer must never change the verdict */
    }
    return reason;
  };
  try {
    return walkBash(command, folder, (seg) => {
      const call = bisectCall(seg);
      if (!call) return undefined;
      if (worktreeKind(call.repo) === "main") return refuse("main_worktree", seg.cwd, BISECT_WORKTREE);
      if (call.sub === "run") {
        const constant = call.constantCommand || inlineBisectOracles(command).some((t) => lintOracle(t, guard.oracleMaxBytes) === "oracle_constant");
        if (constant) return refuse("oracle_constant", seg.cwd, "bisect oracle refused (oracle_constant): the command must run a real check that can tell a good commit from a bad one.");
      }
      if (call.oracle === undefined) return undefined;
      const finding = lintOracle(readOracle(resolve(seg.cwd, call.oracle), guard.oracleMaxBytes), guard.oracleMaxBytes);
      return finding ? refuse(finding, seg.cwd, `bisect oracle refused (${finding}): ${call.oracle} must run a real check that can tell a good commit from a bad one.`) : undefined;
    });
  } catch {
    return refuse("guard_error", folder, "bisect guard could not read this command");
  }
}

// ---- The cause gate (W2 spec 5.2; ADR-0086) ----

/** Why a code write is refused before a suspected cause is recorded. A deny never escalates. */
export function causeGateReason(allow: readonly string[]): string {
  return `This is a bug fix: before you change code, record the suspected cause with the \`cause\` tool (file, line, condition, the first wrong state, why it is upstream of the symptom, and at least one observation). You may already write a reproduction test (${allow.slice(0, 3).join(", ")}), docs, and files under .neo/scratch/.`;
}

/** The first path this call writes that lies inside the gate root and matches no allow glob; for a
 *  write whose targets cannot be read (`git apply`, `git am`, `patch`) a "(hidden targets: …)" marker.
 *  Undefined for any call that writes nothing the gate guards. The reader is `writeItemsOf` (shared with the
 *  instruction-file rule, ADR-0094). Pure apart from `realish`. */
export function causeGateTarget(tool: string, input: Record<string, unknown>, folder: string, gate: CauseGateCtx): string | undefined {
  const root = realish(resolve(gate.root));
  for (const item of writeItemsOf(tool, input, folder)) {
    if ("hidden" in item) return item.hidden;
    if (!("path" in item)) continue; // a whole-tree git operation: judged by the instruction rule, not here
    const t = realish(item.path);
    if (t !== root && !t.startsWith(root + sep)) continue; // outside the root: the fence rules judge it
    if (!matchesAny(relative(root, t), gate.allow)) return relative(root, t) || ".";
  }
  return undefined;
}

/** The cause gate's verdict for one call: a deny, or undefined for "no opinion". Observe never denies.
 *  A throw in the target reader, `open` or `onBlock` fails closed in enforce (deny). */
function causeGateVerdict(tool: string, input: Record<string, unknown>, ctx: GovernorCtx, gate: CauseGateCtx): Verdict | undefined {
  const enforce = gate.mode === "enforce";
  const failed: Verdict = { deny: causeGateReason(gate.allow) };
  let target: string | undefined;
  try {
    target = causeGateTarget(tool, input, startOf(ctx), gate);
  } catch {
    return enforce ? failed : undefined;
  }
  if (target === undefined) return undefined;
  try {
    if (gate.open()) return undefined;
    gate.onBlock?.(tool, target);
  } catch {
    return enforce ? failed : undefined;
  }
  return enforce ? failed : undefined;
}

// ---- Skill and plugin installs (plan v2 S.4; ADR-0094 amended) ----

let skillInstallCfg: InstructionFilesCfg | undefined = DEFAULT_INSTRUCTION_FILES_CFG;

/** Set the install rule's config (the daemon calls this at boot with `governor.instructionFiles`). It starts on with the
 *  defaults, so a run nobody configured is still guarded. No argument = off. */
export function setSkillInstallGuard(cfg?: InstructionFilesCfg): void {
  skillInstallCfg = cfg;
}

// ---- The prod rule set (W5 spec 7.2; ADR-0095) ----

let policy: CompiledPolicy | undefined;
let onPolicyMatch: ((hit: PolicyHit, tool: string, folder: string) => void) | undefined;
let observeEveryMs = 0;
let observeNow: () => number = Date.now;
const observedAt = new Map<string, number>();

/** Set the compiled prod rule set (the daemon calls this at boot and on every rule change). No argument = off:
 *  every decision is today's. `onMatch` is told of each observe-mode hit (the verdict is unchanged); a throw is
 *  ignored. `opts.observeEveryMs` limits it to one call per rule, folder and fingerprint per interval (0 = none). */
export function setPolicy(
  p?: CompiledPolicy,
  onMatch?: (hit: PolicyHit, tool: string, folder: string) => void,
  opts: { observeEveryMs?: number; now?: () => number } = {},
): void {
  policy = p;
  onPolicyMatch = onMatch;
  observeEveryMs = opts.observeEveryMs ?? 0;
  observeNow = opts.now ?? Date.now;
  observedAt.clear();
}

const rank = (v: Verdict): number => ("deny" in v ? 3 : "escalate" in v ? (v.fenced ? 2 : 1) : 0);

/** The stricter of two verdicts: deny > fenced escalation > escalation > allow. Equal strength joins the reasons. */
export function strictest(a: Verdict, b: Verdict): Verdict {
  const ra = rank(a);
  const rb = rank(b);
  if (ra !== rb) return ra > rb ? a : b;
  if ("deny" in a && "deny" in b) return a.deny === b.deny ? a : { deny: `${a.deny}\n\n${b.deny}` };
  if ("escalate" in a && "escalate" in b) {
    const text = a.escalate === b.escalate ? a.escalate : `${a.escalate}\n\nAlso: ${b.escalate}`;
    return a.fenced ? { escalate: text, fenced: true } : { escalate: text };
  }
  return a;
}

/** The policy's verdict for one call, or undefined for "no opinion". Observe-only hits only notify. Fails closed. */
function policyVerdict(tool: string, input: Record<string, unknown>, folder: string, project?: string): Verdict | undefined {
  if (!policy) return undefined;
  let hit: PolicyHit | undefined;
  try {
    hit = policyHit(policy, tool, input, folder, project);
  } catch {
    return { deny: "The prod rule set could not read this call." };
  }
  if (!hit) return undefined;
  if (hit.observeOnly) {
    notifyObserve(hit, tool, folder);
    return undefined;
  }
  if (hit.effect === "deny") return { deny: hit.reason };
  if (hit.effect === "ask") return { escalate: hit.reason, fenced: true };
  return { escalate: hit.reason };
}

function notifyObserve(hit: PolicyHit, tool: string, folder: string): void {
  if (!onPolicyMatch) return;
  try {
    const key = `${hit.rule}\0${folder}\0${hit.fingerprint}`;
    const now = observeNow();
    const last = observedAt.get(key);
    if (observeEveryMs > 0 && last !== undefined && now - last < observeEveryMs) return;
    observedAt.set(key, now);
    onPolicyMatch(hit, tool, folder);
  } catch {
    /* an observer must never change the verdict */
  }
}

/** The governor's verdict for one tool call. On a run that carries the instruction guard (an autonomous path,
 *  ADR-0094) every escalation is fenced: project trust never approves it. */
export function decide(tool: string, input: Record<string, unknown>, ctx: GovernorCtx): Verdict {
  const v = decideChecked(tool, input, ctx);
  return ctx.instructionFiles && "escalate" in v && !v.fenced ? { escalate: v.escalate, fenced: true } : v;
}

function decideChecked(tool: string, input: Record<string, unknown>, ctx: GovernorCtx): Verdict {
  if (ctx.mainWorkspace) {
    return workspaceToolAllowed(tool, ctx.mainWorkspace, ctx.mcpSource)
      ? { allow: true }
      : { deny: "This main workspace exposes only its engine-owned tools; native and foreign tools are unavailable" };
  }
  // The SDK's structured-question tool can't be serviced headlessly: its options never reach
  // the operator's channel and there's no path to feed an answer back. Deny it and steer the
  // worker to ask in plain text — the channel surfaces that and the reply returns as a follow-up.
  if (tool === "AskUserQuestion") {
    return {
      deny:
        "Neo has no structured-question UI here. Ask the operator in plain text instead, written for a non-technical reader in their language: say what is happening and why a choice is needed, list the options numbered with what each one does and its risk, and say which you recommend and why. No code names or ADR numbers unless explained. Their reply arrives as a normal follow-up message. Do not assume a default — wait for the answer.",
    };
  }

  // Plan P2 2.3: no fork helper on a worker path. Deterministic, before the safe-tool allow of `Agent`; a helper type
  // that is not a string is refused too (fails closed).
  if (ctx.denyForks && isForkCall(tool, input) !== undefined) return { deny: FORK_DENY };

  // The held-out suite is engine-only (ADR-0085 §9.6): checked before the lane rule and the safe-tool
  // allow, so no worker path reads or writes it. It only ever makes a decision stricter.
  if (heldOutHit(tool, input, startOf(ctx))) return { deny: HELD_OUT_DENY };
  // Sealed roots (ADR-0114): the live project folder is off limits to a replay session. Stricter only.
  if (ctx.lane?.sealed?.length && rootsHit(tool, input, startOf(ctx), ctx.lane.sealed.filter((r) => r.trim() !== "").map((r) => realish(resolve(r))))) return { deny: SEALED_DENY };

  // A side lane (ADR-0057) never interferes with its project's main task: denied, never escalated —
  // the answer is always no. The normal rules below still apply to what the lane allows.
  if (ctx.lane) {
    const why = laneVerdict(tool, input, { folder: ctx.folder, lane: ctx.lane, start: startOf(ctx) });
    if (why) return { deny: why };
  }

  // A waiter loop that matches its own command line never ends (waselni #1517, 26 Nov: two `until ! pgrep -f
  // "security/scan.sh"` loops held the project's slot for 1.5 h). Deterministic and strict: denied, with the fix.
  if (tool === "Bash" && typeof input.command === "string") {
    if (selfMatchingWaiter(input.command)) return { deny: SELF_WAIT_DENY };
    if (fileWait(input.command) === "multiple") return { deny: FILE_WAIT_DENY };
  }

  // Worker rules the prompt used to carry as prose (spec 2026-12-10 Design A): deterministic, strict, each with the fix.
  if (tool === "Monitor") return { deny: MONITOR_DENY };
  if (tool === "Bash" && input.timeout !== undefined && input.timeout !== null) return { deny: BASH_TIMEOUT_DENY };
  if (tool === "Bash" && skipsHooks(typeof input.command === "string" ? input.command : "", startOf(ctx))) return { deny: NO_VERIFY_DENY };

  // The cause gate (ADR-0086): a bug order edits no code before a suspected cause is recorded. Only
  // for a run that carries the gate; it only ever denies, so it can make a decision stricter.
  if (ctx.causeGate) {
    const why = causeGateVerdict(tool, input, ctx, ctx.causeGate);
    if (why) return why;
  }

  // The prod rule set (W5, ADR-0095): after the rules above, so their denies win; the strictest of this
  // verdict and today's decision wins, so a policy hit never loosens the fence, a publication rule or the
  // instruction rule. No policy set = today's decision, untouched.
  const pol = policyVerdict(tool, input, startOf(ctx), ctx.folder || undefined);
  if (pol) {
    if ("deny" in pol) return pol;
    return strictest(decideAfterPolicy(tool, input, ctx), pol);
  }
  return decideAfterPolicy(tool, input, ctx);
}

function decideAfterPolicy(tool: string, input: Record<string, unknown>, ctx: GovernorCtx): Verdict {
  // A skill or plugin install (plan v2 S.4) asks the operator on EVERY run, operator paths included: a fenced
  // escalation, so trust never approves it. The strictest of it and the rest wins: a deny below still denies, and
  // another escalation is shown on the same card. A reader that throws fails closed to the same card.
  if (skillInstallCfg) {
    let s: Verdict | undefined;
    try {
      s = skillInstallVerdict(tool, input, { start: startOf(ctx) }, skillInstallCfg);
    } catch {
      s = { escalate: "A worker call that may install a skill or plugin could not be read.", fenced: true };
    }
    if (s) return strictest(decideInstruction(tool, input, ctx), s);
  }
  return decideInstruction(tool, input, ctx);
}

function decideInstruction(tool: string, input: Record<string, unknown>, ctx: GovernorCtx): Verdict {
  // Instruction and memory files (ADR-0094): before the safe-tool allow and ADR-0012's standing approval, so a
  // loop cannot write ~/.claude/settings.json. Only an autonomous path carries the guard. A deny ends the call. An
  // ask-mode escalation does not skip the rules below: a deny from them wins, and an escalation from them is
  // shown on the same card (a `git push` in the same command stays visible, ADR-0081).
  if (ctx.instructionFiles) {
    const v = instructionVerdict(tool, input, { folder: ctx.folder, start: startOf(ctx) }, ctx.instructionFiles);
    if (v) {
      if ("deny" in v) return v;
      const rest = decideRest(tool, input, ctx);
      if ("deny" in rest) return rest;
      if ("escalate" in rest) return { escalate: `${(v as { escalate: string }).escalate}\n\nAlso: ${rest.escalate}`, fenced: true };
      return v;
    }
  }

  return decideRest(tool, input, ctx);
}

/** The rules that follow the instruction rule: the safe-tool allow, Neo's own tools, the path fence, the shell rules. */
function decideRest(tool: string, input: Record<string, unknown>, ctx: GovernorCtx): Verdict {
  if (SAFE_TOOLS.has(tool)) return { allow: true };

  // Neo's own in-process MCP tools (dispatch, ...), trusted by PROVENANCE, not by name (reach plan P0.4):
  // a project's configured server named "neo" is foreign. No source (an older CLI) keeps the old rule.
  // Foreign mcp__* falls to default-escalate.
  if (tool.startsWith("mcp__neo__")) {
    if (ctx.mcpSource === undefined || ctx.mcpSource === "sdk") return { allow: true };
    return { escalate: `a tool named like Neo's own (${tool}) served by a ${ctx.mcpSource} MCP server, not by Neo` };
  }

  if (FENCED_TOOLS.has(tool)) {
    const raw = tool === "NotebookEdit" ? input.notebook_path : input.file_path;
    // A relative path starts in the shell's folder (S5, ADR-0092), but is judged against the project folder.
    const given = typeof raw === "string" ? raw : "";
    const path = given && ctx.shellFolder ? resolve(startOf(ctx), given) : given;
    // Another project is never a plain write (ADR-0031): the operator decides. Checked first, so a
    // symlink inside the folder that leads to another project is judged where it really leads.
    const other = path && ctx.projectFence ? foreignProject(path, ctx.folder, ctx.projectFence) : undefined;
    if (other) return { escalate: CROSS(other), fenced: true };
    if (insideFolder(path, ctx.folder)) return { allow: true };
    // The operator's standing approval (ADR-0012). Still needs a path: an empty one writes nothing.
    if (path && ctx.outOfFolderWrites === "allow") return { allow: true };
    // A fence escalation: the operator may approve it, but trust never does (ADR-0011).
    return {
      escalate: `file write outside the project folder: ${path || "(no path)"} (folder: ${ctx.folder || "(unset)"})`,
      fenced: true,
    };
  }

  if (tool === "Bash") {
    const command = typeof input.command === "string" ? input.command : "";
    const other = ctx.projectFence ? bashForeignWrite(command, startOf(ctx), ctx.folder, ctx.projectFence) : undefined;
    if (other) return { escalate: CROSS(other), fenced: true };
    // The opt-in bisect guard (ADR-0086): no bisect in the main checkout, no oracle that decides nothing.
    if (bisectGuard?.enabled) {
      const why = bisectDeny(command, startOf(ctx), bisectGuard);
      if (why) return { deny: why };
    }
    // ADR-0081: prior standing permissions and project trust cannot approve publication.
    const publication = publicationAction(command, startOf(ctx));
    if (publication) return {
      escalate: publicationReason(publication, command),
      fenced: true,
    };
    if (RISKY_BASH.test(command)) return { escalate: `risky shell command: ${command}` };
    return { allow: true };
  }

  // ADR-0121: a browser-kind order works in the browser; the actions that publish, pay or send ask the operator first.
  if (ctx.browserTask === true) {
    const v = browserTaskVerdict(tool, input);
    if (v) return v;
  }

  // ADR-0121: a research-kind order reads the web by design; its links are re-fetched and judged by the engine.
  if (tool === "WebFetch" && ctx.webFetch === true) return { allow: true };

  // Default: escalate. New/unknown SDK tools, WebFetch (exfiltration channel), foreign MCP.
  return { escalate: unknownToolReason(tool) };
}

const BROWSER_PREFIXES = ["mcp__playwright__", "mcp__chrome__"];
/** Browser tools that only read or move around. */
const BROWSER_READ = new Set([
  "browser_navigate", "browser_navigate_back", "browser_snapshot", "browser_take_screenshot", "browser_wait_for", "browser_tabs",
  "browser_console_messages", "browser_network_requests", "browser_network_request", "browser_hover", "browser_resize", "browser_find",
  "browser_close", "list_pages", "select_page", "new_page", "close_page", "navigate_page", "take_snapshot", "take_screenshot",
  "wait_for", "list_console_messages", "get_console_message", "list_network_requests", "get_network_request", "hover", "resize_page",
]);
/** Input that cannot publish, pay or send by itself (typing into a field, picking an option). */
const BROWSER_INPUT = new Set(["browser_type", "browser_fill_form", "browser_select_option", "browser_drag", "browser_drop", "fill", "fill_form", "type_text", "drag"]);
/** Words of an action that publishes, pays or sends. */
export const BROWSER_RISKY = /\b(publish|post|tweet|share|send|submit|pay|payment|buy|purchase|order|checkout|check out|confirm|donate|transfer|subscribe|book|reserve|delete|remove|sign up|register|upload)\b/i;

/** ADR-0121: the browser-task rule. Undefined: not a browser tool (the other rules decide). A click is allowed only when its
 *  description names a safe target; an empty or risky one asks (fails closed). Script, upload and key presses that can
 *  submit (Enter) always ask. Every ask is fenced: trust never approves it. */
export function browserTaskVerdict(tool: string, input: Record<string, unknown>): Verdict | undefined {
  const prefix = BROWSER_PREFIXES.find((p) => tool.startsWith(p));
  if (!prefix) return undefined;
  const name = tool.slice(prefix.length);
  const ask = (what: string): Verdict => ({ escalate: `browser task: ${what} may publish, pay or send. Confirm it first.`, fenced: true });
  if (BROWSER_READ.has(name)) return { allow: true };
  if (BROWSER_INPUT.has(name)) {
    if (input.submit === true) return ask(`${name} with submit`);
    return { allow: true };
  }
  if (name === "browser_press_key" || name === "press_key") {
    const key = typeof input.key === "string" ? input.key : "";
    return /^(enter|return)$/i.test(key.trim()) || key.trim() === "" ? ask(`pressing ${key || "a key"}`) : { allow: true };
  }
  if (name === "browser_click" || name === "click") {
    const what = [input.element, input.text, input.name].filter((x) => typeof x === "string").join(" ").trim();
    if (what === "" || BROWSER_RISKY.test(what)) return ask(`clicking ${what ? `"${what.slice(0, 120)}"` : "an element with no description"}`);
    return { allow: true };
  }
  if (name === "browser_handle_dialog" || name === "handle_dialog") return input.accept === false ? { allow: true } : ask("accepting a dialog");
  // Script, file upload and anything new: always asks.
  return ask(name);
}

/** The reason of the default escalation for a tool the governor does not know. The ONE builder (plan v2 S.3). */
export function unknownToolReason(tool: string): string {
  return `unrecognized tool: ${tool}`;
}

/** True only when `reason` is exactly the unknown-tool reason for `tool`: a reason joined with another rule's
 *  ("Also: …") is not, so a second opinion never sees a call another rule also stopped. */
export function isUnknownToolReason(reason: string, tool: string): boolean {
  return reason === unknownToolReason(tool);
}

export const SELF_WAIT_DENY = "This wait loop can never end: `pgrep -f \"<text>\"` also matches the shell that runs this very command, because the text is in its command line. Wait on a process ID instead (`while kill -0 $PID 2>/dev/null; do sleep 3; done`) with a counter that stops the loop, or run the command in the foreground.";

/** A `while`/`until` loop whose condition is `pgrep -f` / `pgrep -af` on text: the loop's own shell matches it. */
export function selfMatchingWaiter(command: string): boolean {
  return /\b(?:while|until)\b[^;\n]*\bpgrep\s+(?:-[A-Za-z]*f[A-Za-z]*\s+)\S/.test(command);
}

export const MONITOR_DENY = "Monitor is not available here. Run the long command in the background (run_in_background) and end the turn, or poll its output in short foreground steps.";
export const FILE_WAIT_DENY = "This loop can wait forever. With ls, every pattern must match, including each brace alternative. Check the results once or follow the original job. If every file is required, use a counter to bound the checks. Leave the job itself running.";
export const BASH_TIMEOUT_DENY = "Drop the timeout parameter. Run a long command with run_in_background and read its output when it ends, or poll in short foreground steps.";
export const NO_VERIFY_DENY = "Git hooks stay on. Fix the finding the hook reports; if you can show it is a false positive, say why in your report and let the operator decide.";

/** Options of `git commit` / `git push` whose next word is a value, so a `-n` or `--no-verify` there is text, not a flag. */
const VALUE_LONG: Record<string, Set<string>> = {
  commit: new Set(["--file", "--message", "--author", "--date", "--reedit-message", "--reuse-message", "--fixup", "--squash", "--template", "--cleanup", "--trailer", "--pathspec-from-file", "--unified", "--inter-hunk-context"]),
  push: new Set(["--push-option", "--receive-pack", "--exec", "--repo"]),
};
/** Short letters that take a value (the rest of the cluster, or the next word). */
const VALUE_SHORT: Record<string, Set<string>> = { commit: new Set(["F", "m", "c", "C", "t", "U"]), push: new Set(["o"]) };
/** Short letters whose value is only ever attached: the rest of the cluster is that value. */
const ATTACHED_SHORT: Record<string, Set<string>> = { commit: new Set(["u", "S"]), push: new Set() };
/** The config key that moves the hooks folder. */
const HOOK_CONFIG = /^core\.hookspath$/i;

/** The global `-c k=v` pairs and the subcommand with its args, read from the raw words of a git call. */
function gitGlobals(words: string[]): { config: Map<string, string>; sub: string; args: string[] } {
  const config = new Map<string, string>();
  let i = 1;
  for (; i < words.length && words[i]!.startsWith("-"); i++) {
    const w = words[i]!;
    if (w === "-c" && words[i + 1] !== undefined) {
      const kv = words[++i]!;
      const eq = kv.indexOf("=");
      config.set((eq < 0 ? kv : kv.slice(0, eq)).toLowerCase(), eq < 0 ? "" : kv.slice(eq + 1));
    } else if (w === "-C" || w === "--git-dir" || w === "--work-tree" || w === "--namespace") i++;
  }
  return { config, sub: words[i] ?? "", args: words.slice(i + 1) };
}

/** True when a `git commit`/`git push` call in the shell command skips hooks: `--no-verify` (or an unambiguous
 *  abbreviation), `commit -n`, or `-c core.hooksPath`. Found with the shell reader, so the same words in a message,
 *  a file or an `echo` never count. */
export function skipsHooks(command: string, start: string): boolean {
  return walkBash(command, start, (seg) => {
    if (!gitCall(seg)) return undefined;
    const g = gitGlobals(seg.words);
    let sub = g.sub;
    let args = g.args;
    // `git -c alias.X=… X` runs X; an alias not readable as commit/push is scanned as a commit (stricter).
    const alias = g.config.get(`alias.${sub.toLowerCase()}`) ?? g.config.get(`alias.${sub}`);
    if (alias !== undefined) {
      const w = alias.trim().split(/\s+/);
      sub = w[0] === "commit" || w[0] === "push" ? w[0] : "commit";
      args = [...w.slice(1), ...args];
    }
    if (sub !== "commit" && sub !== "push") return undefined;
    for (const [k, v] of g.config) if (HOOK_CONFIG.test(k) && v !== "") return true;
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (a === "--") break;
      if (a.startsWith("--")) {
        const name = a.split("=")[0]!;
        if (name.length >= 9 && "--no-verify".startsWith(name)) return true;
        if (!a.includes("=") && VALUE_LONG[sub]!.has(a)) i++;
        continue;
      }
      if (!/^-[A-Za-z]/.test(a)) continue;
      for (let k = 1; k < a.length; k++) {
        const ch = a[k]!;
        if (ATTACHED_SHORT[sub]!.has(ch)) break;
        if (VALUE_SHORT[sub]!.has(ch)) { if (k === a.length - 1) i++; break; }
        if (ch === "n" && sub === "commit") return true;
      }
    }
    return undefined;
  }) === true;
}
