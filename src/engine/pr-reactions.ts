/**
 * The `pr-reactions` built-in loop gate (ADR-0097, spec §5.1-§5.4): script-only, one fire in order.
 *
 * For each linked PR it reads the PR's state, checks and review text (GitHub READS only: the set is pinned by a
 * spy test), ends a merged or closed PR through `applyEnd`, turns the snapshot into events (`eventsOf`), and — live —
 * queues at most one round per link at a time: `queueRound` marks the events and bumps the round in one ledger
 * transaction, then the round's brief goes to `submitRound` (the daemon's `todo.submit`, T18/T21). A crash between
 * the two leaves a round with no todo; the next fire submits it again. Observe mode only reports.
 *
 * Third-party text goes only into the brief (never into an event row); a failed read changes nothing; the gate never
 * pushes, merges, pulls, comments or re-runs CI. Where a round runs (main queue, a PR lane, or blocked) is decided
 * here from the worktree list and the worker SDK; the PR worktree itself is made by dispatch (T18).
 */
import { raise } from "./attention";
import type { EngineDecisionDeps } from "./engine-decisions";
import { faults } from "./fault";
import type { GitRead, GitResult } from "./git-read";
import type { Cause, Ledger } from "./ledger";
import type { BuiltinGate, BuiltinGateArgs } from "./loop-gate";
import { branchCheckedOut, remoteFor as remoteForRepo } from "./lane-worktree";
import type { OrderSize } from "./order-size";
import { applyEnd } from "./pr-links";
import { PR_LIST_FIELDS, parsePrEnd, parsePrList } from "./pr-facts";
import {
  eventsOf, logTail, roundBrief, type CommentFact, type EventDraft, type PrSnapshot, type ReviewFact,
} from "./pr-rounds";
import type { PrCfg } from "./pr-cfg";
import type { PrEnd, PrEvent, PrLink } from "./pr-types";
import { runCommand } from "./run-command";
import type { WorkKind } from "./verdict";

/** What the daemon wires into the gate (T21); tests pass fakes. */
export interface PrGateExtras {
  /** Reads a failed job's log (default `runCommand`). */
  run?: typeof runCommand;
  /** Hands a round to the todo queue; the reply text, or a throw. A submit that makes no todo (held, refused) is
   *  detected by the gate and retried by the next fire. */
  submitRound?: (r: RoundSubmit) => Promise<string>;
  /** Sends the merge notice (`sendNotice`); absent = the claim is released and the next sync sends it. */
  notice?: (link: PrLink) => Promise<boolean>;
  /** `git worktree list` lookup (default `branchCheckedOut`). */
  checkedOut?: (folder: string, branch: string) => { folder: string } | undefined;
  /** The remote that names the repository (default `remoteFor`). */
  remoteFor?: (folder: string, repo: string) => string | undefined;
  /** Where the worker SDK is read from; default `cfg.providers.ownWork`. */
  ownWork?: () => string;
  /** The thread to file a round under: the dispatcher builds the `Cause` from the link's thread. */
  cause?: (threadId: number) => Cause | undefined;
  /** The engine-decision seam the `dep-updates` gate raises its card through (ADR-0097 §8). */
  engine?: EngineDecisionDeps;
}

export interface RoundSubmit {
  link: PrLink;
  round: number;
  brief: string;
  /** "main": a main-queue todo in the project folder; "pr": a PR lane (side lane of kind `pr`). */
  where: { kind: "main"; remote: string } | { kind: "pr"; remote: string };
  workKind: WorkKind;
  size: OrderSize;
  /** The link's thread (a round is filed under it). */
  threadId?: number;
  cause?: Cause;
}

/** A fixed read bound, not a work limit: a failed job's log is read up to this many times `logMaxChars`, and then
 *  cut to its tail. */
const LOG_READ_FACTOR = 20;
const TIMED_OUT = "timed out";
const OPEN_ROUND = "open round";

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const gateError = (detail: string) => ({ fire: false as const, error: true as const, detail });
const short = (sha: string): string => sha.slice(0, 7);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** A promise raced against a time bound; the loser's result is dropped. */
async function bounded(p: Promise<GitResult>, ms: number): Promise<GitResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<GitResult>((resolve) => { timer = setTimeout(() => resolve({ ok: false, out: "", err: TIMED_OUT }), ms); });
  try { return await Promise.race([p, timeout]); } finally { if (timer) clearTimeout(timer); }
}

/** `gh api --paginate` prints one JSON array per page, back to back. Split at the top level (strings respected). */
export function parseConcatArrays(out: string): unknown[] | undefined {
  const rows: unknown[] = [];
  let depth = 0, start = -1, inStr = false, esc = false;
  for (let i = 0; i < out.length; i++) {
    const c = out[i]!;
    if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === "[" || c === "{") { if (depth === 0) start = i; depth++; }
    else if (c === "]" || c === "}") {
      depth--;
      if (depth < 0) return undefined;
      if (depth === 0) {
        try { const v = JSON.parse(out.slice(start, i + 1)) as unknown; if (Array.isArray(v)) rows.push(...v); else return undefined; } catch { return undefined; }
      }
    }
  }
  return depth === 0 && !inStr ? rows : undefined;
}

/** A bot login in one form: no `app/` prefix, no `[bot]` suffix, lower case. */
export const botName = (login: string): string => login.toLowerCase().replace(/^app\//, "").replace(/\[bot\]$/, "");
/** The bots GitHub itself runs. `gh pr view --json comments,reviews` gives a bot as `{login}` only (no `is_bot`, no
 *  `[bot]`), so the config's bot lists and this short list decide who is a bot there. */
const GITHUB_BOTS = ["github-actions", "dependabot", "copilot"];
const botLogin = (login: string, flag: unknown, known: ReadonlySet<string>): boolean =>
  flag === true || login.endsWith("[bot]") || login.startsWith("app/") || known.has(botName(login));
export const knownBots = (lists: ReadonlyArray<readonly string[]>): Set<string> => new Set([...GITHUB_BOTS, ...lists.flat()].map(botName));

function reviewOf(r: unknown, known: ReadonlySet<string>): ReviewFact | undefined {
  if (!isObj(r) || !str(r.id)) return undefined;
  const a = isObj(r.author) ? r.author : {};
  const login = str(a.login);
  return { id: str(r.id), author: login, association: str(r.authorAssociation) || "NONE", isBot: botLogin(login, a.is_bot, known), state: str(r.state), body: str(r.body), at: str(r.submittedAt) };
}
function commentOf(r: unknown, known: ReadonlySet<string>): CommentFact | undefined {
  if (!isObj(r) || !str(r.id)) return undefined;
  const a = isObj(r.author) ? r.author : {};
  const login = str(a.login);
  return { id: str(r.id), author: login, association: str(r.authorAssociation) || "NONE", isBot: botLogin(login, a.is_bot, known), body: str(r.body), at: str(r.createdAt) };
}
function restCommentOf(r: unknown, known: ReadonlySet<string>): CommentFact | undefined {
  if (!isObj(r) || (typeof r.id !== "number" && !str(r.id))) return undefined;
  const u = isObj(r.user) ? r.user : {};
  const login = str(u.login);
  const line = typeof r.line === "number" ? r.line : typeof r.original_line === "number" ? r.original_line : undefined;
  return {
    id: String(r.id), author: login, association: str(r.author_association) || "NONE", isBot: botLogin(login, u.type === "Bot", known),
    body: str(r.body), at: str(r.created_at), ...(str(r.path) ? { path: str(r.path) } : {}), ...(line !== undefined ? { line } : {}),
  };
}

/** The snapshot of one PR from `gh pr view` (state, checks, reviews, conversation) and the inline-comment rows;
 *  undefined when the view is not a PR we can read. */
export function snapshotOf(repo: string, view: unknown, inline: unknown[], known: ReadonlySet<string> = knownBots([])): { snap: PrSnapshot; end: PrEnd | undefined } | undefined {
  const pr = parsePrList([view], repo)[0];
  if (!pr || !isObj(view)) return undefined;
  const list = <T>(v: unknown, f: (x: unknown) => T | undefined): T[] => (Array.isArray(v) ? v.flatMap((x) => { const y = f(x); return y ? [y] : []; }) : []);
  return {
    snap: { pr, reviews: list(view.reviews, (x) => reviewOf(x, known)), comments: list(view.comments, (x) => commentOf(x, known)), reviewComments: list(inline, (x) => restCommentOf(x, known)) },
    end: parsePrEnd(view),
  };
}

function prLedger(d: BuiltinGateArgs): Ledger | undefined {
  const l = d.ledger as Partial<Ledger> | undefined;
  return l && typeof l.prLinks === "function" && typeof l.queueRound === "function" ? (l as Ledger) : undefined;
}

export type Where = { kind: "main" | "pr"; remote: string } | { kind: "blocked"; why: string; detail: string };

function describeEvents(events: PrEvent[], headSha: string): string {
  const by = (k: PrEvent["kind"]) => events.filter((e) => e.kind === k);
  const people = (list: PrEvent[]) => [...new Set(list.map((e) => `${e.author ?? "?"}${e.association ? ` (${e.association})` : ""}`))].join(", ");
  const parts: string[] = [];
  const ci = by("ci");
  if (ci.length) parts.push(`${ci.length} failed check${ci.length === 1 ? "" : "s"} at ${short(ci[0]!.headSha ?? headSha)}`);
  const rv = by("review");
  if (rv.length) parts.push(`${rv.length} review${rv.length === 1 ? "" : "s"} by ${people(rv)}`);
  const rc = by("review_comment");
  if (rc.length) parts.push(`${rc.length} inline comment${rc.length === 1 ? "" : "s"} by ${people(rc)}`);
  const cm = by("comment");
  if (cm.length) parts.push(`${cm.length} comment${cm.length === 1 ? "" : "s"} by ${people(cm)}`);
  return parts.join(", ");
}

export const prReactionsGate: BuiltinGate = async (loop, ctx, d) => {
  try {
    const ledger = prLedger(d);
    const pr: PrCfg | undefined = d.pr ?? d.cfg?.pr;
    const read = d.read;
    if (!ledger || !pr || !read) return gateError("built-in gate not available: pr-reactions");
    if (!pr.links.enabled) return { fire: false, detail: "PR links are off" };
    const x = d.prExtras ?? {};
    const cfg = pr.reactions;
    const now = (d.now ?? Date.now)();
    const lines: string[] = [];
    const notes: string[] = [];
    const run = x.run ?? runCommand;
    const checkedOut = x.checkedOut ?? ((f: string, b: string) => branchCheckedOut(f, b));
    const remoteFor = x.remoteFor ?? ((f: string, r: string) => remoteForRepo(f, r));
    const ownWork = x.ownWork?.() ?? d.cfg?.providers?.ownWork;
    const bots = knownBots([pr.deps.botLogins, cfg.allowBots]);
    const gh = (folder: string, args: string[]) => bounded(read.gh(folder, args), cfg.callTimeoutMs);

    const raiseItem = (link: PrLink, kind: string, title: string, detail: string, facts: Record<string, string | number>): void => {
      raise(ledger, { project: link.project, folder: link.folder, source: "loop", kind, key: `link:${link.id}`, title, detail, severity: "normal", url: link.url, facts: { pr: link.number, repo: link.repo, ...facts } }, now, { reopenOnChange: true });
    };
    const ref = (l: PrLink) => `${l.project}#${l.number}`;

    for (const link of ledger.prLinks({}).filter((l) => l.state === "open" || l.state === "paused")) {
      try {
        // 2a. The snapshot: the only GitHub reads of the loop (plus the failed jobs' logs below).
        const view = await gh(link.folder, ["pr", "view", String(link.number), "--json", `${PR_LIST_FIELDS},state,mergedAt,closedAt,mergeCommit,reviews,comments`]);
        const inlineRead = view.ok
          ? await gh(link.folder, ["api", "--method", "GET", `repos/${link.repo}/pulls/${link.number}/comments`, "--paginate"])
          : { ok: false, out: "", err: view.err };
        let parsedView: unknown;
        try { parsedView = view.ok ? JSON.parse(view.out) : undefined; } catch { parsedView = undefined; }
        const inline = inlineRead.ok ? parseConcatArrays(inlineRead.out) : undefined;
        const got = parsedView !== undefined && inline ? snapshotOf(link.repo, parsedView, inline, bots) : undefined;
        if (!got) { notes.push(`${ref(link)}: not readable${(inlineRead.err ?? view.err) ? ` (${inlineRead.err ?? view.err})` : ""}`); continue; }
        const { snap, end } = got;
        // 2b. An ended PR.
        if (end && end.state !== "OPEN") {
          if (await applyEnd({ ledger, now: () => now, notice: x.notice ?? (async () => false) }, link, end)) lines.push(`${ref(link)} ${end.state === "MERGED" ? "merged" : "closed"}`);
          continue;
        }
        // 2c-d. The local tip and the events.
        const tip = await read.git(link.folder, ["rev-parse", "--verify", "--quiet", `refs/heads/${link.headBranch}`]);
        const localTip = tip.ok ? tip.out.trim() || undefined : undefined;
        // Ahead: the PR head is an ancestor of the local tip (unpushed work). Behind or diverged: it is not (spec §5.2).
        const tipDiffers = localTip !== undefined && localTip !== snap.pr.headSha;
        const tipAhead = tipDiffers && (await read.git(link.folder, ["merge-base", "--is-ancestor", snap.pr.headSha, localTip!])).ok;
        const drafts = eventsOf(link, snap, localTip, cfg, tipAhead);
        const fresh = ledger.insertPrEvents(link.id, drafts.map(({ text: _t, ...e }) => e), now);
        const withheld = drafts.filter((e) => e.state === "withheld" && fresh.includes(e.key));
        if (withheld.length) {
          const all = ledger.prEvents(link.id, ["withheld"]);
          const authors = [...new Set(all.map((e) => e.author ?? "?"))].join(", ");
          raiseItem(link, "pr_comment_withheld", `${ref(link)}: ${all.length} comment${all.length === 1 ? "" : "s"} withheld from ${authors}`,
            `Text from ${authors} on ${link.repo}#${link.number} is not passed to the worker.`, { count: all.length, authors });
        }
        // 4. A paused link only records.
        if (link.state === "paused") continue;
        // Stale: a ci event of a head that is no longer the PR head is never delivered.
        const news = ledger.prEvents(link.id, ["new"]);
        const stale = news.filter((e) => e.kind === "ci" && e.headSha !== snap.pr.headSha).map((e) => e.key);
        if (stale.length) ledger.skipEvents(link.id, stale, "stale");
        const current = news.filter((e) => !stale.includes(e.key));
        const open = ledger.openRoundTodo(link.id);
        // 3. Observe: report, mark skipped, queue nothing.
        if (ctx.observe) {
          if (!open && current.length) {
            lines.push(`observe · would queue round ${link.rounds + 1} for ${ref(link)}: ${describeEvents(current, snap.pr.headSha)}`);
            ledger.skipEvents(link.id, current.map((e) => e.key), "observe");
          }
          continue;
        }
        if (open) { notes.push(`${ref(link)}: ${OPEN_ROUND}`); continue; }
        // A round queued by an earlier fire that never got its todo is submitted again, before any new round.
        // The delivered round is recorded on the link, not read from the todo row (a pruned row would run it again).
        const pending = link.rounds > link.deliveredRound
          ? ledger.prEvents(link.id, ["queued"]).filter((e) => e.round === link.rounds) : [];
        if (pending.length === 0 && current.length === 0) continue;
        // 5c. Where it runs (before the round is made: a blocked round leaves its events `new`).
        const where = decideWhere(link, ownWork, checkedOut, remoteFor);
        if (where.kind === "blocked") {
          raiseItem(link, "pr_round_blocked", `${ref(link)}: a PR round cannot start`, where.detail, { why: where.why });
          notes.push(`${ref(link)}: blocked (${where.why})`);
          continue;
        }
        // A PR lane needs the local branch to equal or contain the PR head (spec §5.4): behind or diverged = no round,
        // the events stay new, a `pr_diverged` item names both shas. Checked before a round is counted.
        if (pending.length === 0 && where.kind === "pr" && tipDiffers && !tipAhead) {
          raiseItem(link, "pr_diverged", `${link.project}#${link.number}: the local branch ${link.headBranch} differs from the PR`,
            `The local branch is behind the PR head or has diverged from it. No round runs until the branch is reconciled.`,
            { branch: link.headBranch, local: localTip!.slice(0, 12), remote: snap.pr.headSha.slice(0, 12) });
          notes.push(`${ref(link)}: local branch differs from the PR head`);
          continue;
        }
        let round = link.rounds;
        let events: PrEvent[] = pending;
        if (pending.length === 0) {
          const q = ledger.queueRound(link.id, now, cfg.maxRounds);
          if (!q) continue;
          if ("paused" in q) {
            raiseItem(link, "pr_paused", `${ref(link)} is paused after ${cfg.maxRounds} rounds`, `Resume it to let Neo react again.`, { rounds: cfg.maxRounds, total: link.rounds });
            lines.push(`${ref(link)} paused after ${cfg.maxRounds} rounds`);
            continue;
          }
          round = q.round;
          events = ledger.prEvents(link.id, ["queued"]).filter((e) => e.round === round);
        }
        // 5a, 5c. The brief (logs read now, text from this snapshot) and the submit.
        const brief = await buildBrief(link, round, where, events, drafts, snap, { read, run, cfg, ledger });
        const todo = ledger.todoById(link.todoId ?? -1);
        const submit = x.submitRound;
        if (!submit) { notes.push(`${ref(link)}: no todo queue to hand round ${round} to`); continue; }
        const cause = link.threadId !== undefined ? x.cause?.(link.threadId) : undefined;
        const reply = await submit({
          link, round, brief, where, workKind: todo?.workKind ?? "feature", size: cfg.size,
          ...(link.threadId !== undefined ? { threadId: link.threadId } : {}), ...(cause ? { cause } : {}),
        });
        lines.push(ledger.todoForRound(link.id, round)
          ? `queued round ${round} for ${ref(link)}: ${describeEvents(events, snap.pr.headSha)}`
          : `round ${round} for ${ref(link)} not queued yet (${reply.split("\n")[0]!.trim()}); the next fire submits it again`);
      } catch (e) {
        faults.report("prReactions.link", e, { linkId: link.id });
        notes.push(`${ref(link)}: ${errMsg(e)}`);
      }
    }
    return lines.length ? { fire: true, context: lines.join("\n") } : { fire: false, detail: notes.length ? notes.join("; ") : "nothing to do" };
  } catch (e) {
    return gateError(`pr-reactions: ${errMsg(e)}`);
  }
};

/** Spec §5.4, rules 1-4 (and the remote the brief names). */
export function decideWhere(
  link: PrLink, ownWork: string | undefined,
  checkedOut: (folder: string, branch: string) => { folder: string } | undefined,
  remoteFor: (folder: string, repo: string) => string | undefined,
): Where {
  const co = checkedOut(link.folder, link.headBranch);
  const remote = remoteFor(link.folder, link.repo);
  const blocked = (why: string, detail: string): Where => ({ kind: "blocked", why, detail });
  if (!remote) return blocked("no remote", `No git remote of ${link.folder} names ${link.repo}, so a round cannot push or fetch.`);
  // Codex has no governor hook to hold a round's one push, so no round runs under it, in a lane or in the folder.
  if (ownWork === "codex") return blocked("codex", "A PR round requires the Claude worker's governor. Full-access Codex cannot run a PR side lane.");
  if (co && co.folder === link.folder) return { kind: "main", remote };
  if (co) return blocked("worktree", `Branch ${link.headBranch} is checked out in ${co.folder}. Finish or remove that worktree first.`);
  return { kind: "pr", remote };
}

async function buildBrief(
  link: PrLink, round: number, where: { kind: "main" | "pr"; remote: string }, events: PrEvent[], drafts: EventDraft[], snap: PrSnapshot,
  c: { read: GitRead; run: typeof runCommand; cfg: PrCfg["reactions"]; ledger: Ledger },
): Promise<string> {
  const byKey = new Map(drafts.map((e) => [e.key, e]));
  const out: Array<EventDraft & { log?: string }> = [];
  for (const e of events) {
    const d = byKey.get(e.key);
    const base: EventDraft & { log?: string } = d ?? { key: e.key, kind: e.kind, state: "new", ...(e.headSha ? { headSha: e.headSha } : {}), ...(e.author ? { author: e.author } : {}), ...(e.association ? { association: e.association } : {}) };
    if (e.kind === "ci") {
      const check = snap.pr.checks.find((k) => k.jobId && e.key === `ci:${e.headSha}:${k.jobId}`);
      if (check?.jobId) {
        const r = await c.run(["gh", "run", "view", "--job", check.jobId, "--log-failed"], {
          cwd: link.folder, timeoutMs: c.cfg.callTimeoutMs, maxOutputChars: c.cfg.logMaxChars * LOG_READ_FACTOR,
        });
        const tail = r.exit === 0 ? logTail(r.stdout, c.cfg) : "";
        if (tail) base.log = tail;
      }
    }
    out.push(base);
  }
  const commits = await c.read.git(link.folder, ["log", "--oneline", `${where.remote}/${link.baseBranch}..${link.headBranch}`]);
  const todo = link.todoId !== undefined ? c.ledger.todoById(link.todoId) : undefined;
  const summary = todo ? (todo.summary ?? todo.brief.split("\n")[0]!.slice(0, 160)) : undefined;
  const claim = link.orderId ? c.ledger.latestClaim(link.orderId) : undefined;
  return roundBrief({
    link, round, where: where.kind, remote: where.remote, cfg: c.cfg,
    ...(summary ? { origin: { summary, ...(claim?.summary ? { claimSummary: claim.summary } : {}) } } : {}),
    commits: commits.ok ? commits.out.split("\n").filter(Boolean) : [], events: out,
  });
}
