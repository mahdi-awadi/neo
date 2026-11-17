// Side lanes (ADR-0057): small, independent todos run beside a project's main task. The chief of
// staff picks the lane and kind when it writes the brief; this module holds the rules the engine
// enforces with them — the kinds, the config, the start check and the governor's lane verdict.
import { isAbsolute, join, resolve, sep } from "node:path";
import { GIT_WRITE, gitCall, realish, walkBash, writeTargets } from "./bash-walk";
import { tmpdir } from "node:os";

/** The kinds the chief of staff may pick (its tool schema and `laneArgError` use these). */
export const CHIEF_LANE_KINDS = ["read-only", "ops", "test", "code"] as const;
export type ChiefLaneKind = (typeof CHIEF_LANE_KINDS)[number];
/** What a side-lane todo declares it does (CONTEXT.md "Lane kind"). `pr` is engine-only (ADR-0097): the engine
 *  starts it for a PR round; the chief of staff cannot pick it. */
export const LANE_KINDS = [...CHIEF_LANE_KINDS, "pr"] as const;
export type LaneKind = (typeof LANE_KINDS)[number];

export function isLaneKind(x: unknown): x is LaneKind {
  return typeof x === "string" && (LANE_KINDS as readonly string[]).includes(x);
}

export function isChiefLaneKind(x: unknown): x is ChiefLaneKind {
  return typeof x === "string" && (CHIEF_LANE_KINDS as readonly string[]).includes(x);
}

/** The shared-folder kinds: they never write the project's files (ADR-0057), so they need no clean tree and no
 *  handoff of the project's earlier session. A free project runs them as a side lane too, not in the main lane. */
export function isSharedFolderKind(x: unknown): x is "read-only" | "ops" | "test" {
  return x === "read-only" || x === "ops" || x === "test";
}

/** A todo's lane: the project's one main session, or a side lane of a declared kind. */
export type Lane = { lane: "main" } | { lane: "side"; kind: LaneKind };

/** A live side-lane session's marker (SessionInfo.lane). `projectFolder` is the project the lane
 *  belongs to — for `code` the session's own folder is its worktree. */
export interface SessionLane {
  kind: LaneKind;
  projectFolder: string;
  todoId?: number;
  /** A customer session (ADR-0093): fresh, single-brief, fenced, never reachable by operator input. */
  customer?: true;
  /** A `pr` lane (ADR-0097): the PR's head branch and the remote it lives on; the only push it may ask for. */
  pr?: { branch: string; remote: string; linkId: number };
  /** Folders every tool is denied (ADR-0114 §7): a golden replay's live project folder and memory folder. */
  sealed?: string[];
}

/** The `lanes` config block (docs/CONFIG.md). */
export interface LanesCfg {
  /** false → every brief goes to the queue, as before ADR-0057. */
  enabled: boolean;
  /** Side lanes one project may run at once. 0 = none. */
  maxSidePerProject: number;
  /** Dispatch runs (main and side) the host may run at once before a side lane waits. */
  maxDispatchesHost: number;
  /** Where `code` lanes get their temporary worktrees (absolute; outside the work root). */
  worktreeRoot: string;
  /** How a brief with no lane is placed. Only "none" (the queue) in v1; reserved for a classifier. */
  noLaneClassifier: "none";
}

export const DEFAULT_LANES_CFG: LanesCfg = {
  enabled: true,
  maxSidePerProject: 1,
  maxDispatchesHost: 3,
  worktreeRoot: join(tmpdir(), "neo-lanes"),
  noLaneClassifier: "none",
};

/** Parse the config value; a missing or bad field keeps its default. */
export function readLanesCfg(raw: unknown): LanesCfg {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const count = (v: unknown, min: number): v is number => typeof v === "number" && Number.isInteger(v) && v >= min;
  return {
    enabled: typeof r.enabled === "boolean" ? r.enabled : DEFAULT_LANES_CFG.enabled,
    maxSidePerProject: count(r.maxSidePerProject, 0) ? r.maxSidePerProject : DEFAULT_LANES_CFG.maxSidePerProject,
    maxDispatchesHost: count(r.maxDispatchesHost, 1) ? r.maxDispatchesHost : DEFAULT_LANES_CFG.maxDispatchesHost,
    worktreeRoot: typeof r.worktreeRoot === "string" && isAbsolute(r.worktreeRoot) ? r.worktreeRoot : DEFAULT_LANES_CFG.worktreeRoot,
    noLaneClassifier: "none",
  };
}

// ---- The governor's lane verdict ----------------------------------------------------------------

/** `docker …`/`docker compose …`/`docker-compose …` and `systemctl` subcommands that start, stop,
 *  rebuild or remove what a project runs on. A side lane never does these: the main task uses them. */
const CONTAINER_LIFECYCLE = /^(restart|stop|start|up|down|kill|rm|build|create|pause|unpause|reload|prune|run|remove|scale|update)$/;
/** Flags of `docker`/`docker compose` that take a value (so the value is not the subcommand). */
const DOCKER_VALUE_FLAGS = new Set([
  "-f", "--file", "-p", "--project-name", "--project-directory", "--env-file", "--profile", "--ansi", "--progress", "--parallel",
  "-H", "--host", "--context", "-c", "--config", "-l", "--log-level",
]);
/** `docker <object> <sub>` groups whose lifecycle subcommands a side lane may not run. */
const DOCKER_OBJECTS = new Set(["compose", "container", "service", "system", "volume", "network", "image", "builder", "stack"]);

/** The container/service lifecycle action a command takes, e.g. "docker compose restart". */
function lifecycleAction(words: string[]): string | undefined {
  // Wrappers (`sudo`, `timeout`, `nohup`, …) are already removed by the shell reader.
  let w = words;
  if (w[0] === "systemctl") {
    const sub = w.slice(1).find((x) => !x.startsWith("-"));
    return sub && CONTAINER_LIFECYCLE.test(sub) ? `systemctl ${sub}` : undefined;
  }
  if (w[0] === "service") {
    const sub = w.slice(1).filter((x) => !x.startsWith("-"))[1];
    return sub && CONTAINER_LIFECYCLE.test(sub) ? `service ${sub}` : undefined;
  }
  let head: string;
  if (w[0] === "docker-compose") {
    head = "docker-compose";
    w = w.slice(1);
  } else if (w[0] === "docker") {
    head = "docker";
    w = w.slice(1);
  } else return undefined;
  for (let i = 0; i < w.length; i++) {
    const x = w[i]!;
    if (DOCKER_VALUE_FLAGS.has(x)) {
      i++;
      continue;
    }
    if (x.startsWith("-")) continue;
    if (DOCKER_OBJECTS.has(x)) {
      head += ` ${x}`;
      continue;
    }
    // A plain `docker run` starts a new, separate container (a one-off tool): it is not the main task's.
    if (head === "docker" && x === "run") return undefined;
    return CONTAINER_LIFECYCLE.test(x) ? `${head} ${x}` : undefined;
  }
  return undefined;
}

/** True when `p` (absolute) is `dir` or inside it — judged where symlinks really lead. */
function within(p: string, dir: string): boolean {
  const d = realish(resolve(dir));
  const t = realish(p);
  return t === d || t.startsWith(d + sep);
}

/** The git subcommands a customer session may run (ADR-0093): an allowlist, never a denylist. Reading history and
 *  the tree; a `code` session adds the ones that change only its own worktree and branch. */
const CUSTOMER_GIT_READ = new Set(["status", "log", "diff", "show", "ls-files", "ls-tree", "cat-file", "rev-parse", "blame", "grep", "describe", "shortlog", "rev-list", "show-ref", "for-each-ref", "merge-base", "diff-tree", "name-rev", "branch"]);
const CUSTOMER_GIT_CODE = new Set(["add", "commit", "rm", "mv", "restore", "checkout"]);
/** `git branch` forms that only list. */
const BRANCH_LIST_FLAGS = new Set(["-a", "-r", "-v", "-vv", "-l", "--list", "--all", "--remotes", "--show-current", "--verbose"]);

/** Why a customer session may not run this git command, or undefined (ADR-0093). Beyond the allowlist: no `-c` or
 *  exec-path override (they run code), and the repository must be the session's own folder. */
function customerGitVerdict(git: { repo: string; sub: string; args: string[] }, words: string[], folder: string, kind: LaneKind): string | undefined {
  const head = words.slice(0, words.length - git.args.length);
  if (head.some((w) => w === "-c" || w.startsWith("--config-env") || w.startsWith("--exec-path"))) return "`git -c` / `--exec-path` (they run code)";
  if (!within(git.repo, folder)) return `git outside its own folder (${git.repo})`;
  const allowed = CUSTOMER_GIT_READ.has(git.sub) || (kind === "code" && CUSTOMER_GIT_CODE.has(git.sub));
  if (!allowed) return `\`git ${git.sub}\``;
  if (git.sub === "branch" && !git.args.every((a) => BRANCH_LIST_FLAGS.has(a))) return "`git branch` other than listing";
  if (git.sub === "checkout" && !git.args.includes("--")) return "`git checkout` of another branch";
  return undefined;
}

/** The one push a `pr` lane may ask for: `git push <remote> <branch>` or `git push <remote> HEAD:<branch>` for its
 *  own remote and branch, with no flag, no `+` or `:` refspec, no extra word and no `git -c` override. It then meets
 *  the publication fence (fresh approval). Undefined = passes the lane rule. */
function prPushVerdict(git: { sub: string; args: string[] }, words: string[], lane: SessionLane): string | undefined {
  const pr = lane.pr;
  const allowed = pr ? `\`git push ${pr.remote} ${pr.branch}\` or \`git push ${pr.remote} HEAD:${pr.branch}\`` : "no push (this lane has no PR branch)";
  const text = (what: string) => `${what} (the only push a PR lane may ask for is ${allowed})`;
  if (!pr) return text("`git push`");
  const head = words.slice(0, words.length - git.args.length);
  if (head.some((w) => w === "-c" || w.startsWith("--config-env") || w.startsWith("--exec-path"))) return text("`git -c` on a push");
  const [remote, spec, ...rest] = git.args;
  if (rest.length > 0 || remote !== pr.remote || (spec !== pr.branch && spec !== `HEAD:${pr.branch}`)) return text(`\`git push${git.args.length ? ` ${git.args.join(" ")}` : ""}\``);
  return undefined;
}

/** Why a side lane may not do this — the deny text — or undefined when the lane rules allow it (the
 *  normal governor rules still apply after). Shared-folder kinds (`read-only`, `ops`, `test`) never
 *  write the project's files, run a git write or touch container lifecycle; `read-only` writes only in
 *  the temp dir. `code` works only in its worktree (the session folder): never the main project folder,
 *  never another branch, never a push, never container lifecycle. ADR-0057. */
export function laneVerdict(tool: string, input: Record<string, unknown>, ctx: { folder: string; lane: SessionLane; start?: string }): string | undefined {
  const { lane } = ctx;
  const folder = ctx.start ?? ctx.folder; // where relative paths and `cd`s start: the shell's folder (ADR-0092)
  const kind = lane.kind;
  const no = (what: string) =>
    `side lane (${kind}): ${what} is not allowed — a side lane must not interfere with the project's main task. ` +
    `Do what you can without it, then say in your result that this step needs the main lane, so the chief of staff can queue it with lane "queue".`;
  const temp = resolve(tmpdir());
  // May this lane write the file at absolute path `p`?
  const writable = (p: string): boolean => {
    if (p === "/dev/null" || p === "/dev/stdout" || p === "/dev/stderr") return true; // discarding output
    if (within(p, lane.projectFolder)) return false;
    // A customer `code` session writes only inside its own worktree (ADR-0093), never anywhere else on the host.
    if (lane.customer && kind === "code") return within(p, ctx.folder);
    // read-only: only under the temp dir — and not through a link there that leads elsewhere.
    return kind === "read-only" ? within(p, temp) : true;
  };

  if (tool === "Write" || tool === "Edit" || tool === "NotebookEdit") {
    const raw = tool === "NotebookEdit" ? input.notebook_path : input.file_path;
    const p = resolve(resolve(folder), typeof raw === "string" ? raw : "");
    return writable(p) ? undefined : no(`writing ${p}`);
  }
  if (tool !== "Bash") return undefined;
  const command = typeof input.command === "string" ? input.command : "";
  return walkBash(command, folder, (seg) => {
    const at = (p: string) => resolve(resolve(seg.cwd), p);
    for (const r of seg.redirects) if (!writable(at(r))) return no(`writing ${at(r)}`);
    const life = lifecycleAction(seg.words);
    if (life) return no(`\`${life}\` (it would restart or change containers or services the main task uses)`);
    const git = gitCall(seg);
    if (git) {
      if (lane.customer) {
        const bad = customerGitVerdict(git, seg.words, ctx.folder, kind);
        return bad ? no(`${bad} in a customer session (it could move the operator's branches or leave its folder)`) : undefined;
      }
      if (kind !== "code" && kind !== "pr") return GIT_WRITE.test(git.sub) ? no(`\`git ${git.sub}\` (git writes belong to the main lane)`) : undefined;
      if (within(git.repo, lane.projectFolder) && GIT_WRITE.test(git.sub)) return no(`\`git ${git.sub}\` in the main project folder`);
      if (git.sub === "push") {
        const bad = kind === "pr" ? prPushVerdict(git, seg.words, lane) : "`git push`";
        return bad ? no(bad) : undefined;
      }
      // Refs are shared with the main checkout: a code lane never moves, deletes or renames them.
      if (git.sub === "update-ref" || git.sub === "symbolic-ref") return no(`\`git ${git.sub}\` (refs are shared with the main checkout)`);
      if (git.sub === "branch" && git.args.some((a) => /^(-[dDmMfcC]+|--delete|--move|--force|--copy)$/.test(a))) {
        return no("`git branch` delete, rename or force (refs are shared with the main checkout)");
      }
      // `git stash` writes refs/stash, which the worktrees share with the main checkout.
      if (git.sub === "stash") return no("`git stash` (it writes the shared refs/stash; commit your work instead)");
      if (git.sub === "switch") return no("`git switch` (stay on your side branch)");
      if (git.sub === "checkout" && !git.args.includes("--")) return no("`git checkout` of another branch (stay on your side branch; `git checkout -- <file>` is fine)");
      return undefined;
    }
    for (const p of writeTargets(seg)) if (!writable(at(p))) return no(`writing ${at(p)}`);
    return undefined;
  });
}

/** What a side-lane worker is told first (ADR-0057). The governor enforces the same rules; this lets
 *  the worker plan around them instead of discovering them by denial. */
export function lanePreamble(kind: LaneKind, project: string, wt?: { path: string; branch: string; base: string; remote?: string }): string {
  const head = `SIDE LANE (${kind}) — you run BESIDE ${project}'s main task, which owns its working tree, its branch and its containers. Do only this one brief, then end with your result.`;
  const rules: Record<LaneKind, string> = {
    "read-only": "Read and check only. Write no files except under the temp dir; no git writes; never start, stop, restart or rebuild containers or services.",
    ops: "Run commands against the running services (DB rows through `docker exec`, API calls, logs, status). Never edit the project's files, never run git writes, never start, stop, restart or rebuild containers or services.",
    test: "Run the tests or checks as the code is now. Never edit the project's files, never run git writes, never start, stop, restart or rebuild containers or services.",
    code: wt
      ? `Work only in your own git worktree ${wt.path} on branch ${wt.branch} (from ${wt.base}). Commit your change there. Never touch the main folder, never switch branches, never push, never start, stop, restart or rebuild containers. The engine removes the worktree when you end and queues a main-lane todo to merge ${wt.branch} into ${wt.base}.`
      : "Work only in your own git worktree.",
    pr: wt
      ? `Work only in your own git worktree ${wt.path} on the pull request's branch ${wt.branch}. Commit your fixes there. Never touch the main folder, never switch branches, never start, stop, restart or rebuild containers. The only push you may ask for is \`git push ${wt.remote ?? "<remote>"} ${wt.branch}\` (it asks the operator first); never push any other branch or remote, never force, delete or tag. Never merge, pull or touch GitHub. The engine removes the worktree when you end; no merge todo follows.`
      : "Work only in your own git worktree on the pull request's branch.",
  };
  return `${head} ${rules[kind]} If the brief needs anything else, do what you can and say in your result that the rest needs the main lane (lane "queue").`;
}

/** Whether a side todo may start now (ADR-0057): `ok`; `wait` for a side slot (a cap or a hold), or
 *  `queue` — it cannot be a side lane at all here, so it goes to the main lane's queue. */
export function canStartSide(
  s: { sideRunning: number; hostRunning: number; codex: boolean; kind?: LaneKind; hold?: string },
  cfg: LanesCfg,
): { ok: true } | { wait: string } | { queue: string } {
  if (!cfg.enabled) return { queue: "side lanes are off (lanes.enabled)" };
  if (s.codex && s.kind !== "read-only") return { queue: "this side lane needs the Claude worker SDK's governor hook; Codex supports read-only side lanes" };
  if (s.hold) return { wait: s.hold };
  if (s.sideRunning >= cfg.maxSidePerProject) {
    return { wait: `${cfg.maxSidePerProject} side lane${cfg.maxSidePerProject === 1 ? "" : "s"} already run${cfg.maxSidePerProject === 1 ? "s" : ""} in this project (lanes.maxSidePerProject)` };
  }
  if (s.hostRunning >= cfg.maxDispatchesHost) return { wait: `the host already has ${s.hostRunning} dispatch runs going (lanes.maxDispatchesHost ${cfg.maxDispatchesHost})` };
  return { ok: true };
}

/** The main-lane todo that merges a finished `code` side lane's branch (ADR-0057). */
export function mergeBrief(branch: string, base: string, todoId: number, title: string): string {
  return (
    `Merge branch \`${branch}\` into \`${base}\`. It holds the work of code side lane #${todoId} (${title}), done in a ` +
    `separate worktree while this project was busy. Review its commits (\`git log ${base}..${branch}\`), merge it, run the ` +
    `relevant tests, then delete the branch. If it conflicts with what changed on ${base} meanwhile, resolve it properly.`
  );
}

/** How the chief of staff picks a lane — the `dispatch` and `todo` tool descriptions carry it (ADR-0057). */
export const LANE_GUIDE =
  'Lanes: set `lane: "side"` with a `kind` for a SHORT task that does not edit the files, branch or containers the project\'s main task uses — ' +
  "it then runs at once BESIDE a busy project instead of waiting in its queue (or waits only for a free side slot). Kinds: " +
  "`ops` (DB rows, users, passwords, API calls, docker status), `test` (run a test or check on the code as it is), " +
  "`read-only` (look and report), `code` (a small change that needs no running stack — made in its own worktree on a side branch; the engine queues a main-lane todo to merge it). " +
  "The engine enforces the kind: a side lane that edits the project, runs git writes or restarts containers is denied. " +
  'Anything else, or when unsure: `lane: "queue"` (the default) — the brief waits its turn in the main lane.';

/** Codex cannot enforce Claude's command-level ops, test and code lane restrictions. */
export const CODEX_LANE_GUIDE =
  'Codex supports read-only side lanes: for a short inspection beside a busy project use `lane: "side"` and `kind: "read-only"`. ' +
  'The lane cannot write project files, access the network, Docker or MCP tools, or alter running services. For ops, test and code use `lane: "queue"`; those tasks wait for the main lane.';

/** The refusal for `lane: "side"` without a valid kind, else undefined. */
export function laneArgError(lane: unknown, kind: unknown): string | undefined {
  if (lane !== "side") return undefined;
  return isChiefLaneKind(kind) ? undefined : `lane "side" needs a \`kind\`: one of ${CHIEF_LANE_KINDS.map((k) => `"${k}"`).join(", ")}. Nothing was queued.`;
}
