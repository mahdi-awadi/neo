// Dispatch reporting (ADR-0007): what a running or finished dispatch tells its DISPATCHER (the
// company session) and the operator. Deterministic text built from engine-observed facts — elapsed
// time, current activity, the worker's latest note, the folder's last commit — never AI.
//
// Two channels, two rules:
//   • progress digests are best-effort and live only: delivered into a LIVE company, never waking
//     it, never stored (a stale digest is worthless);
//   • final results are durable: queued in the ledger's dispatcher inbox FIRST, then delivered —
//     waking an idle company — so a reload, a crash or a closed company session cannot lose one.
//     Whatever is still pending rides along with the next delivery, or is prepended to the
//     operator's next message to the company (pipeline.ts).
import { splitCommands } from "./bash-walk";
import { git, gitRun, gitRunAsync, uncommittedFrom, type GitRun, type GitRunner, type GitRunWithStatus } from "./git-read";
import type { Cause, Ledger } from "./ledger";
import type { Registry } from "./registry";
import { recordedOperatorStop, stopLine } from "./run-stop";
import type { Provider, SessionControl, SessionInfo } from "../types";
import type { WorkClass } from "./budget";
import { assertSoloWorker, soloEnabled, SoloHold } from "./solo-worker";
import { checkSignature, firstErrorLine } from "./verify";

/** Where an interrupted dispatch stopped — what the dispatcher needs to resume it. */
export interface StopPoint {
  /** `<short sha> <subject> (<relative age>)` of the folder's HEAD. */
  lastCommit?: string;
  /** The worker's latest prose line (never a tool line). */
  lastNote?: string;
  /** The worker's last activity label (e.g. "Agent: Implement Task 6"). */
  lastActivity?: string;
}

/** How the dispatch module reaches the dispatcher. `wake` asks to resume an idle company; a link
 *  that cannot deliver (no live company, draining, reopening) returns false and the caller keeps
 *  the report. `cause` is the thread the report belongs to: the company's turn that reads it is
 *  filed there (spec §3.3, "the result goes back to its thread"). */
export interface DispatcherLink {
  /** Optional negative hint. A positive result never authorizes or guarantees a delivery. */
  available?(): boolean;
  /** An idle wake may fail after admission. The receiver can return the exact claim
   *  until the SDK accepts its first input. Restoring it twice is harmless. */
  deliver(text: string, opts: { wake: boolean; cause?: Cause; undelivered?: () => void }): boolean | Promise<boolean>;
}

/** Max chars of a worker note quoted in a digest / stop point — one line, never a wall of text. */
const NOTE_MAX = 280;

/** The folder's HEAD commit as `<sha> <subject> (<age>)`, or undefined (not a repo, git missing,
 *  timeout). Read-only and bounded. */
export function lastCommitIn(folder: string): string | undefined {
  return git(folder, ["log", "-1", "--format=%h %s (%cr)"])?.trim() || undefined;
}

/** One bounded, read-only git query (git-read.ts is the process boundary). */
export { git } from "./git-read";

/** Paths with uncommitted changes (modified, staged or untracked) under this folder, relative to the
 *  repo root, minus its own `HANDOFF.md` (the folder may be a sub-folder of its repo). `[]` = clean;
 *  undefined = not under version control: not a repo, a folder its repo ignores (a desk under the
 *  gitignored /home/neo/agent, ADR-0048), or git failed. */
export function uncommittedIn(folder: string): string[] | undefined {
  const state = gitState(folder);
  return state.kind === "repo" ? state.files : undefined;
}

/** What git says about a folder (ADR-0128): `repo` (with its uncommitted paths, `[]` = clean), `unversioned`
 *  (inside a working repo that ignores it, e.g. a desk under a gitignored folder: nothing to commit, nothing to lose) or `unreadable`
 *  (git did not run or failed: unknown, so callers fail closed). `run` is the seam tests inject. */
export type GitState = { kind: "repo"; files: string[] } | { kind: "unversioned" } | { kind: "unreadable" };

export function gitState(folder: string, probe: GitRunWithStatus = gitRun, run: GitRunner = git): GitState {
  return gitWorktreeState(folder, probe, run).state;
}

type WorktreeSnapshot = { root?: string; head?: string; state: GitState };
type WorkingFolder = { root: string; head?: string; prefix: string };
// --revs-only leaves off the SHA in a worktree without its first commit.
const locationArgs = () => ["rev-parse", "--is-inside-work-tree", "--show-toplevel", "--show-prefix", "--revs-only", "HEAD"];
const ignoreArgs = () => ["check-ignore", "-q", "."];
const statusArgs = () => ["status", "--porcelain", "--untracked-files=all", "-z"];

function workingFolder(inside: GitRun, visibility: () => GitRun): WorkingFolder | WorktreeSnapshot {
  // Only a folder inside a working repo that the repo ignores is unversioned. Not in any repo (exit 128), a missing
  // folder, a timeout, a signal, a spawn error or any other failure proves nothing: unreadable (fail closed).
  const lines = inside.stdout.split("\n");
  const [yes, root, prefix] = lines;
  const head = lines.length === 5 ? lines[3] : undefined;
  // rev-parse uses line delimiters. Reject ambiguous paths, preserving significant spaces.
  if (inside.status !== 0 || yes !== "true" || !root || lines.at(-1) !== "" || (prefix && !prefix.endsWith("/")) ||
      (lines.length !== 4 && (!head || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(head)))) {
    return { state: { kind: "unreadable" } };
  }
  // check-ignore exits 0 when the folder is ignored, 1 when it is not; any other outcome is a failure.
  const ignored = visibility();
  if (ignored.status === 0) return { root, state: { kind: "unversioned" } };
  if (ignored.status !== 1) return { root, state: { kind: "unreadable" } };
  return { root, head, prefix: prefix ?? "" };
}
function worktreeFiles({ root, head, prefix }: WorkingFolder, out: string | undefined): WorktreeSnapshot {
  if (out === undefined || (out.length > 0 && !out.endsWith("\0"))) return { root, state: { kind: "unreadable" } };
  return { root, head, state: { kind: "repo", files: uncommittedFrom(out, prefix) } };
}

/** Read the root, prefix and optional HEAD from the same observation. No result is shared across checks. */
export function gitWorktreeState(folder: string, probe: GitRunWithStatus = gitRun, run: GitRunner = git): WorktreeSnapshot {
  const where = workingFolder(probe(folder, locationArgs()), () => probe(folder, ignoreArgs()));
  return "state" in where ? where : worktreeFiles(where, run(folder, statusArgs()));
}

/** Let other projects and web commands proceed during a launch inventory.
 * The two read-only probes are independent. Only a visible worktree needs status. */
export async function gitWorktreeStateAsync(folder: string, probe: (folder: string, args: string[]) => Promise<GitRun> = gitRunAsync): Promise<WorktreeSnapshot> {
  const [inside, ignored] = await Promise.all([probe(folder, locationArgs()), probe(folder, ignoreArgs())]);
  const where = workingFolder(inside, () => ignored);
  if ("state" in where) return where;
  const files = await probe(folder, statusArgs());
  return worktreeFiles(where, files.status === 0 ? files.stdout : undefined);
}

/** Branch, HEAD (`<sha> <subject>`) and uncommitted paths, read from git — the facts a handoff note
 *  must not take from the worker's word. `{}` outside a repo. */
export function gitFacts(folder: string): { branch?: string; head?: string; uncommitted?: string[] } {
  const uncommitted = uncommittedIn(folder);
  if (uncommitted === undefined) return {};
  const branch = git(folder, ["rev-parse", "--abbrev-ref", "HEAD"])?.trim() || undefined;
  const head = git(folder, ["log", "-1", "--format=%h %s"])?.trim() || undefined;
  return { branch, head, uncommitted };
}

function oneLine(text: string, max = NOTE_MAX): string {
  const first = text.split("\n").find((l) => l.trim())?.trim() ?? "";
  return first.length > max ? `${first.slice(0, max - 1)}…` : first;
}

function elapsed(ms: number): string {
  const totalMin = Math.max(0, Math.floor(ms / 60_000));
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h > 0 ? `${h}h${String(m).padStart(2, "0")}m` : `${m}m`;
}

/** One digest line for a running dispatch. Says plainly that no reply is needed, so the dispatcher
 *  does not spend a turn answering it. */
export function progressDigest(p: {
  project: string;
  elapsedMs: number;
  activity?: string;
  lastNote?: string;
  lastCommit?: string;
}): string {
  const parts = [`[dispatch progress] ${p.project} — running ${elapsed(p.elapsedMs)}`];
  if (p.activity) parts.push(`now: ${oneLine(p.activity, 120)}`);
  if (p.lastCommit) parts.push(`last commit: ${oneLine(p.lastCommit, 160)}`);
  if (p.lastNote) parts.push(`latest note: «${oneLine(p.lastNote)}»`);
  return `${parts.join(" · ")} (FYI — no reply needed)`;
}

/** "stopped at — …" for an abnormal end, or "" when nothing is known. */
export function formatStopPoint(s: StopPoint): string {
  const parts: string[] = [];
  if (s.lastCommit) parts.push(`last commit: ${oneLine(s.lastCommit, 160)}`);
  if (s.lastNote) parts.push(`latest note: «${oneLine(s.lastNote)}»`);
  if (s.lastActivity) parts.push(`last activity: ${oneLine(s.lastActivity, 120)}`);
  return parts.length ? `stopped at — ${parts.join(" · ")}` : "";
}

/** The final-result text the dispatcher receives. `ref` (the thread's ref, e.g. `m4g2`) tells the
 *  company which operator thread the result answers: `[dispatch result · m4g2]`. */
export function dispatchResultText(p: { project: string; ok: boolean; summary: string; stop?: StopPoint; ref?: string }): string {
  const head = `[dispatch result${p.ref ? ` · ${p.ref}` : ""}] ${p.project}: ${p.summary || (p.ok ? "done" : "failed")}`;
  const stop = p.stop ? formatStopPoint(p.stop) : "";
  return stop ? `${head}\n${stop}` : head;
}

/** A live operator handle can also receive automated reports. Admit each input under its
 * own class before taking notes or inbox entries, even if the session began interactively. */
export function soloDeliveryHold(session: SessionInfo, workClass: WorkClass, control?: SessionControl, selected?: Provider): string | undefined {
  if (!soloEnabled()) return;
  const sdk = control?.tools?.provider;
  const provider = sdk === "claude" ? "subscription" : sdk ?? (control ? session.sdkProvider : undefined) ?? selected;
  if (!provider || session.customerDriven || control?.claudeBilling === "api") return "Solo mode could not confirm this session's subscription.";
  try {
    assertSoloWorker(session.order, { provider, lane: session.lane, requestedProvider: selected,
      spend: { labels: { source: "company", workClass } } });
  } catch (error) {
    return error instanceof SoloHold ? error.message : "Solo mode could not confirm the current limits.";
  }
}

/** The default link: a follow-up into the company's LIVE control. It cannot wake an idle company
 *  (that needs the pipeline — see pipeline.ts `deliverToCompany`), and it refuses a closing control
 *  or a draining engine, where a pushed follow-up would be lost. */
export function liveCompanyLink(registry: Registry, lifecycle?: { draining(): boolean }): DispatcherLink {
  function target() {
    if (lifecycle?.draining()) return;
    const company = registry.getDefault();
    const control = company ? registry.getControl(company.id) : undefined;
    if (company && control && control.closed?.() !== true) return { company, control };
  }
  return {
    available: () => !!target(),
    deliver(text, opts) {
      const current = target();
      if (!current) return false;
      const { company, control } = current;
      if (soloDeliveryHold(company, "background", control)) return false;
      // A dispatch result is an engine brief for the company: it waits for the turn, never steers it. Its
      // cause is marked engine-written: the turn it starts is not the operator's message (ADR-0072).
      try {
        if (opts.cause) control.followUp(text, "after-turn", { ...opts.cause, engine: true });
        else control.followUp(text, "after-turn");
      } catch (error) {
        if (error instanceof SoloHold) return false;
        throw error;
      }
      return true;
    },
  };
}

/** Deliver every pending inbox report in one message (oldest first). Rows are marked delivered
 *  BEFORE the attempt — so a concurrent flush can't send them twice — and put back on failure. The
 *  message carries the newest report's cause (one input has one cause, spec §4.2). */
export async function flushDispatcherInbox(ledger: Ledger, link: DispatcherLink, now: number): Promise<boolean> {
  // Live-only links have no way to wake an offline recipient. Avoid reading, claiming and
  // restoring every report on every completion while retaining the empty-inbox success signal.
  let unavailable: boolean;
  try { unavailable = link.available?.() === false; }
  catch { unavailable = true; }
  if (unavailable) return !ledger.hasPendingDispatcherReports();
  const claim = claimDispatcherInbox(ledger, now);
  if (!claim) return true;
  let ok = false;
  try {
    const { cause, text } = claim;
    ok = await link.deliver(text, { wake: true, ...(cause ? { cause } : {}), undelivered: claim.restore });
  } catch {
    ok = false;
  }
  if (!ok) claim.restore();
  return ok;
}

/** A delivery owns only the rows it read. A failed launch must not undo an
 *  unrelated, successful flush or hide reports received during startup. */
export function claimDispatcherInbox(ledger: Ledger, now: number) {
  return ledger.transaction(() => {
    const pending = ledger.pendingDispatcherReports();
    if (!pending.length) return undefined;
    const ids = pending.map(r => r.id);
    ledger.setDispatcherReportsDelivered(ids, now);
    let restored = false;
    return {
      text: pending.map(r => r.text).join("\n\n"),
      cause: pending.findLast(r => r.cause)?.cause,
      restore() {
        if (restored) return;
        ledger.transaction(() => ledger.setDispatcherReportsDelivered(ids, null));
        restored = true;
      },
    };
  });
}

/** Take every pending report as one block (marking them delivered) — for prepending to the
 *  operator's next message to the company. Undefined when the inbox is empty. */
export function takeDispatcherInbox(ledger: Ledger, now: number): string | undefined {
  return claimDispatcherInbox(ledger, now)?.text;
}

/** A committed end closes the boot recovery window. When a report is due, it must be
 *  visible in the same commit. Build the text and read any Git facts before taking the lock. */
export function recordDispatchEnd(
  ledger: Ledger,
  input: NonNullable<Parameters<Ledger["recordEvent"]>[1]>,
  report?: { project: string; text: string; at: number },
): void {
  ledger.transaction(() => {
    ledger.recordEvent("dispatch_end", input);
    if (report) ledger.queueDispatcherReport(report.project, report.text, report.at, input.cause);
  });
}

/** Recover a missing end, returning the number of reports queued for the live dispatcher.
 *  The worker outcome may already be durable even if the report transaction was interrupted. */
export function recoverInterruptedDispatches(
  ledger: Ledger,
  opts: {
    now: number;
    windowMs: number;
    lastCommit?: (folder: string) => string | undefined;
    /** A note for a run whose todo the queue keeps and re-runs by itself (ADR-0027) — it replaces the
     *  "resume it" advice, so the dispatcher never re-dispatches work the queue will retry. */
    todoNote?: (orderId: string) => string | undefined;
  },
): number {
  const readCommit = opts.lastCommit ?? lastCommitIn;
  const runs = ledger.unfinishedDispatches(opts.now - opts.windowMs);
  let queued = 0;
  for (const run of runs) {
    const project = run.project ?? run.folder ?? "dispatch";
    const outcome = ledger.getOutcome(run.orderId);
    const completed = outcome?.status === "done";
    // A run the operator stopped is over, not cut by the restart (ADR-0167): never resume or re-run it.
    const stop = completed ? undefined : recordedOperatorStop(ledger, run.orderId);
    const stopped = !completed && (stop !== undefined || outcome?.status === "stopped");
    const end = {
      orderId: run.orderId, folder: run.folder, at: opts.now, cause: run.cause,
      data: { project, ok: completed, timedOut: false, ...(completed ? { recovered: true } : stopped ? { stopped: true } : { interrupted: "engine restart" }) },
    };
    if (run.noDispatcher) {
      recordDispatchEnd(ledger, end);
      continue;
    }
    // Read at boot, so it is the folder's HEAD NOW — a later run may have moved it past this one.
    const head = !completed && run.folder ? readCommit(run.folder) : undefined;
    const kept = stopped ? undefined : opts.todoNote?.(run.orderId);
    const stoppedText = stopped
      ? `${stop ? stopLine(stop, opts.now) : outcome!.summary}\nThe operator stopped this run. Do not retry it or send the task again unless the operator asks.`
      : undefined;
    const text =
      dispatchResultText({
        project,
        ok: completed,
        summary: completed ? outcome.summary
          : stoppedText ? stoppedText
          : kept ? "interrupted by an engine restart before it finished" : "interrupted by an engine restart before it finished — resume it from where it stopped",
      }) + (head ? `\nstopped at — folder HEAD now: ${head}` : "") + (kept ? `\n${kept}` : "");
    recordDispatchEnd(ledger, end, { project, text, at: opts.now });
    queued++;
  }
  return queued;
}

/** Digests in a row with the same fingerprint before a dispatch counts as spinning (spec §8.1). */
export const DISPATCH_SPIN_DIGESTS_DEFAULT = 3;
/** The same tool call (tool, exact input AND same output) this many times in a row in one turn
 *  counts as a loop (spec §8.1). */
export const TOOL_LOOP_LIMIT_DEFAULT = 8;
/** Tools whose repeats are waiting, not looping: polling a background shell or task. */
export const TOOL_LOOP_EXEMPT_DEFAULT = ["BashOutput", "TaskOutput"];

/** A digest's fingerprint (spec §8.1): the activity label with absolute paths, hex runs and numbers
 *  replaced by `#`, the latest note and the HEAD line. Two equal fingerprints: the worker was
 *  active, but nothing it reports has changed. `waitOutput` (optional) is the hash of the last
 *  bounded Bash wait's output: a wait whose output changes is progress; one that never changes
 *  keeps the fingerprint equal, so the digest alert stays the backstop for it. */
export function digestFingerprint(label: string | undefined, note: string | undefined, head: string | undefined, waitOutput?: string): string {
  const norm = (label ?? "")
    .replace(/(?:\/[^\s/]+)+\/?/g, "#") // absolute paths
    .replace(/\b[0-9a-f]{7,}\b/gi, "#") // hex runs (shas, ids)
    .replace(/\d+/g, "#")
    .trim();
  const parts = [norm, note ?? "", head ?? ""];
  if (waitOutput !== undefined) parts.push(waitOutput);
  return parts.join("\u0000");
}

/** A Bash command that is a bounded wait: a `for`/`while`/`until` loop (closed by `done`) with a
 *  `sleep <n>` or `read -t <n>` in it. Quote-aware (a quoted loop is text, not a loop). Polling like
 *  this is waiting, not spinning; the digest alert still catches a wait whose output never changes. */
export function isBoundedWait(command: string): boolean {
  if (typeof command !== "string" || command.trim() === "") return false;
  const segs = splitCommands(command).map((x) => x.trim());
  const opensLoop = segs.some((x) => /^(?:for|while|until)\s/.test(x));
  const closes = segs.some((x) => x === "done" || x.startsWith("done "));
  if (!opensLoop || !closes) return false;
  return segs.some((x) => {
    const c = x.replace(/^(?:do|then|else|\{)\s+/, "");
    return /^sleep\s+\d+(?:\.\d+)?[smhd]?(?:\s|$)/.test(c) || /^read\s(?:.*\s)?-t\s*\d+(?:\.\d+)?(?:\s|$)/.test(c);
  });
}

/** Counts repeats, no AI (spec §8.1). `digest`: spinning once when the same fingerprint came
 *  `digests` times in a row (`changed`: it differs from the previous one). `tool`: true once when
 *  the same (tool, hash) came `toolLoopLimit` times in a row (the hash is opaque: the caller hashes the
 *  input AND the output); `turnEnd` resets that count. */
export function createSpinWatch(o: { digests: number; toolLoopLimit: number }) {
  let fp: string | undefined;
  let fpCount = 0;
  let fpAlerted = false;
  let call: string | undefined;
  let callCount = 0;
  let callAlerted = false;
  return {
    digest(next: string): { spinning: boolean; changed: boolean } {
      const changed = next !== fp;
      if (changed) (fp = next), (fpCount = 1), (fpAlerted = false);
      else fpCount++;
      const spinning = !fpAlerted && fpCount >= o.digests;
      if (spinning) fpAlerted = true;
      return { spinning, changed };
    },
    tool(name: string, inputHash: string): boolean {
      const k = `${name}\u0000${inputHash}`;
      if (k !== call) (call = k), (callCount = 1), (callAlerted = false);
      else callCount++;
      if (callAlerted || callCount < o.toolLoopLimit) return false;
      return (callAlerted = true);
    },
    turnEnd(): void {
      call = undefined;
      callCount = 0;
      callAlerted = false;
    },
  };
}

/** One no-progress trigger (spec §6.7): the signature that reached `repeat`, how often, and the raw command and line. */
export interface NoProgressHit {
  signature: string;
  count: number;
  command: string;
  line: string;
}

/** Counts check-failure signatures in one run, no AI (spec §6.7). A signature is `normalize(command) + "\0" +
 *  firstErrorLine(output)` (verify.ts `checkSignature`, the one shape `failureSignature` uses too). Sources: a
 *  worker Bash call whose command matches `pattern` and whose result is an error, and every failed verification
 *  (`fail`). Occurrences need not be consecutive. A signature triggers when it first reaches `repeat`, and at most
 *  `maxPerRun` triggers fire in the run. */
export function createCheckFailureWatch(o: { repeat: number; pattern: string; maxPerRun?: number }) {
  const re = new RegExp(o.pattern);
  const counts = new Map<string, number>();
  const raw = new Map<string, { command: string; line: string }>();
  const calls = new Map<string, string>(); // tool-use id → a matching Bash command
  let fired = 0;
  const max = o.maxPerRun ?? Number.POSITIVE_INFINITY;
  /** Count one sighting; the hit when it is a new trigger. */
  const see = (signature: string, seen: { command: string; line: string }): NoProgressHit | undefined => {
    const count = (counts.get(signature) ?? 0) + 1;
    counts.set(signature, count);
    raw.set(signature, seen);
    if (count !== o.repeat || fired >= max) return undefined;
    fired++;
    return { signature, count, ...seen };
  };
  return {
    onToolUse(id: string | undefined, name: string, input: unknown): void {
      if (!id || name !== "Bash") return;
      const command = (input as { command?: unknown } | null)?.command;
      if (typeof command === "string" && re.test(command)) calls.set(id, command);
    },
    onToolResult(id: string | undefined, isError: boolean, text?: string): NoProgressHit | undefined {
      if (!id) return undefined;
      const command = calls.get(id);
      calls.delete(id);
      if (!command || !isError) return undefined;
      return see(checkSignature(command, text), { command, line: firstErrorLine(text) });
    },
    /** A failed verification's signature (or any other source). True when it is a new trigger. */
    fail(signature: string, seen?: { command: string; line: string }): boolean {
      const [command = "", line = ""] = signature.split("\0");
      return see(signature, seen ?? { command, line }) !== undefined;
    },
    count: (signature: string): number => counts.get(signature) ?? 0,
    /** The raw command and line last seen for a signature. */
    raw: (signature: string): { command: string; line: string } | undefined => raw.get(signature),
  };
}

/** The note a no-progress trigger delivers into the worker (spec §6.7); the diagnosis is cut at `noteMaxChars`. */
export function noProgressNote(p: { command: string; count: number; line: string; diagnosis?: string; noteMaxChars: number }): string {
  const head = `[Neo · no progress] You ran \`${p.command}\` ${p.count} times and it failed the same way: \`${p.line}\`.`;
  const dx = p.diagnosis?.trim();
  const look = dx ? ` A fresh read-only look says: ${dx.length > p.noteMaxChars ? `${dx.slice(0, Math.max(0, p.noteMaxChars - 1))}…` : dx}` : "";
  return `${head}${look} Change your approach; if you are stuck, end with \`report\` status \`handback\` and say why.`;
}

/** Commit shas named in the trailer line (W7 spec §8.5 names up to 10, then `+N`). */
const TRAILER_LINE_SHAS = 10;
const TRAILER_SHA_LEN = 7;

/** The result line for commits still without Neo's trailers after the trailer finish (W7 spec §8.4); none when nothing is missing. */
export function trailerFinishLine(missing: string[]): string | undefined {
  if (missing.length === 0) return undefined;
  const shown = missing.slice(0, TRAILER_LINE_SHAS).map((s) => s.slice(0, TRAILER_SHA_LEN)).join(", ");
  const more = missing.length > TRAILER_LINE_SHAS ? ` +${missing.length - TRAILER_LINE_SHAS}` : "";
  return `⚠ ${missing.length} ${missing.length === 1 ? "commit" : "commits"} without Neo trailers (${shown}${more})`;
}
