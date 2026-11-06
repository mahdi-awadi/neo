// Deterministic tool policy: allow a known-safe set, path-fence writes, escalate everything
// else to a human. Default-ESCALATE: a tool this file doesn't recognize asks the operator.
// This is half of the "AI orders, engine governs" boundary (the other half is the provider
// firewall). Wired into the SDK twice, through this ONE function: a PreToolUse hook (runs before a
// project's settings allow rules; ADR-0006) and the `canUseTool` callback. Autonomous paths (loops,
// customer-driven briefs) auto-deny escalations, so for them default-escalate = default-deny.
import { closeSync, constants, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Verdict } from "../types";
import { GIT_WRITE, gitCall, realish, walkBash, writeTargets } from "./bash-walk";
import { bisectCall, inlineBisectOracles, lintOracle } from "./bisect-guard";
import { publicationAction } from "./github-actions-policy";
import type { CauseGateCtx } from "./cause";
import { laneVerdict, type SessionLane } from "./lanes";
import { matchesAny } from "./verify-profile";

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
}

export const DEFAULT_GOVERNOR_CFG: GovernorCfg = {
  outOfFolderWrites: "allow",
  approvalRemindMs: 30 * 60 * 1000,
  approvalTimeoutMs: 2 * 60 * 60 * 1000,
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
}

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

/** Why a worker is refused the held-out suite folder (ADR-0085 §9.6). */
export const HELD_OUT_DENY = "The held-out suite is engine-only: workers may not read or write it.";

let heldOutRoots: string[] = [];

/** Set the held-out suite roots (the daemon calls this at boot). Each is resolved with `realish`; an empty
 *  root is dropped (it would match everything). No roots = the fence is inert. */
export function setHeldOutRoots(roots: string[]): void {
  heldOutRoots = roots.filter((r) => r.trim() !== "").map((r) => realish(resolve(r)));
}

/** True when `p` (resolved against `base`) lies at or under a held-out root. */
function underHeldOut(p: string, base: string): boolean {
  const t = realish(resolve(resolve(base), p));
  return heldOutRoots.some((r) => t === r || t.startsWith(r + sep));
}

/** True when this tool call reaches the held-out suite folder: a file tool's path, or any path-like word,
 *  redirect or current folder of a Bash segment (through the shared shell reader). Inert with no roots.
 *  Tool level only (ADR-0085): code that reads the folder indirectly is not caught. Fails closed. */
export function heldOutHit(tool: string, input: Record<string, unknown>, folder: string): boolean {
  if (heldOutRoots.length === 0) return false;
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
 *  Undefined for any call that writes nothing the gate guards. Pure apart from `realish`. */
export function causeGateTarget(tool: string, input: Record<string, unknown>, folder: string, gate: CauseGateCtx): string | undefined {
  const str = (k: string) => (typeof input[k] === "string" ? (input[k] as string) : "");
  const root = realish(resolve(gate.root));
  const guarded = (p: string, base: string): string | undefined => {
    if (!p) return undefined;
    const t = realish(resolve(resolve(base), p));
    if (t !== root && !t.startsWith(root + sep)) return undefined; // outside the root: the fence rules judge it
    return matchesAny(relative(root, t), gate.allow) ? undefined : relative(root, t) || ".";
  };
  switch (tool) {
    case "Write":
    case "Edit":
    case "MultiEdit":
      return guarded(str("file_path"), folder);
    case "NotebookEdit":
      return guarded(str("notebook_path") || str("file_path"), folder);
    case "Bash":
      return walkBash(str("command"), folder, (seg) => {
        for (const r of seg.redirects) {
          const hit = guarded(r, seg.cwd);
          if (hit) return hit;
        }
        const hidden = `(hidden targets: ${seg.words.join(" ").slice(0, 80)})`;
        const git = gitCall(seg);
        if (git) {
          const a = git.args;
          // These rewrite the tree from a source whose files cannot be read here.
          if (/^(apply|am|cherry-pick|merge|revert)$/.test(git.sub)) return hidden;
          if (git.sub === "stash" && /^(pop|apply)$/.test(a[0] ?? "")) return hidden;
          if (git.sub === "reset" && a.includes("--hard")) return hidden;
          if (git.sub === "checkout" || git.sub === "restore") {
            for (const p of gitPathArgs(git.sub, a, resolve(seg.cwd))) {
              const hit = guarded(p, seg.cwd);
              if (hit) return hit;
            }
          }
          return undefined;
        }
        if (seg.words[0]!.split("/").pop() === "patch") return hidden;
        for (const p of writeTargets(seg)) {
          const hit = guarded(p, seg.cwd);
          if (hit) return hit;
        }
        return undefined;
      });
    default:
      return undefined;
  }
}

/** The paths a `git checkout` / `git restore` call overwrites: every word after `--`; otherwise the
 *  positional words (restore: all of them; checkout: all but the leading ref, and a lone word only when
 *  it names an existing file, since it may be a branch). Values of `--source`/`-s`/`-b`/`-B` are skipped. */
function gitPathArgs(sub: string, args: string[], cwd: string): string[] {
  const dd = args.indexOf("--");
  if (dd >= 0) return args.slice(dd + 1);
  const pos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const w = args[i]!;
    if (w === "--source" || w === "-s" || w === "-b" || w === "-B" || w === "--orphan" || w === "--pathspec-from-file") i++;
    else if (!w.startsWith("-")) pos.push(w);
  }
  if (sub === "restore") return pos;
  if (pos.length > 1) return pos.slice(1);
  return pos.length === 1 && existsSync(resolve(cwd, pos[0]!)) ? pos : [];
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

export function decide(tool: string, input: Record<string, unknown>, ctx: GovernorCtx): Verdict {
  // The SDK's structured-question tool can't be serviced headlessly: its options never reach
  // the operator's channel and there's no path to feed an answer back. Deny it and steer the
  // worker to ask in plain text — the channel surfaces that and the reply returns as a follow-up.
  if (tool === "AskUserQuestion") {
    return {
      deny:
        "Neo has no structured-question UI here. Ask the operator in plain text instead, written for a non-technical reader in their language: say what is happening and why a choice is needed, list the options numbered with what each one does and its risk, and say which you recommend and why. No code names or ADR numbers unless explained. Their reply arrives as a normal follow-up message. Do not assume a default — wait for the answer.",
    };
  }

  // The held-out suite is engine-only (ADR-0085 §9.6): checked before the lane rule and the safe-tool
  // allow, so no worker path reads or writes it. It only ever makes a decision stricter.
  if (heldOutHit(tool, input, startOf(ctx))) return { deny: HELD_OUT_DENY };

  // A side lane (ADR-0057) never interferes with its project's main task: denied, never escalated —
  // the answer is always no. The normal rules below still apply to what the lane allows.
  if (ctx.lane) {
    const why = laneVerdict(tool, input, { folder: ctx.folder, lane: ctx.lane, start: startOf(ctx) });
    if (why) return { deny: why };
  }

  // The cause gate (ADR-0086): a bug order edits no code before a suspected cause is recorded. Only
  // for a run that carries the gate; it only ever denies, so it can make a decision stricter.
  if (ctx.causeGate) {
    const why = causeGateVerdict(tool, input, ctx, ctx.causeGate);
    if (why) return why;
  }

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
      escalate: `${publication} needs fresh explicit operator approval for this action and downstream CI/CD effects; the 2026-11-03 policy supersedes prior standing publication/deploy permissions. Local edits/tests/commits remain allowed. ${command}`,
      fenced: true,
    };
    if (RISKY_BASH.test(command)) return { escalate: `risky shell command: ${command}` };
    return { allow: true };
  }

  // Default: escalate. New/unknown SDK tools, WebFetch (exfiltration channel), foreign MCP.
  return { escalate: `unrecognized tool: ${tool}` };
}
