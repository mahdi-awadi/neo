// ADR-0131. The operator works in the same checkout. No patch, shell text or SDK session is imported.
import { spawnSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { Ledger, TodoRow } from "./ledger";
import { branchOf, headOf, type GitRunner } from "./git-read";
import { engineTimeouts } from "./limits";
import { isReverifyEligible } from "./reverify-eligibility";
import { commitFinishInFlight } from "./commit-finish";
import { handoffInFlight } from "./context-policy";
import { ownWorkOrder } from "./own-work";
import { findSecret } from "./secret-patterns";
import { scanStoredText } from "./text-scan";
import { summarizeBrief } from "./todo-title";
import { NATIVE_KEY, nativeLeases, overlapsCheckout, ownsNativeGate, type NativeLease } from "./native-lock";

export const NATIVE_USAGE = "/native take <todo> claude|codex <file>… · /native inspect|cancel <todo> · /native return <todo> <full SHA>";
const DAY = 86_400_000;
const QUARANTINE = "Handoff quarantined. Check the clean checkout, branch, base revision and file scope.";
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
class Refusal extends Error {}
function requireFact(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Refusal(reason);
}

// Do not inherit the daemon's credentials, alternate Git directories, external diff or replacement objects.
const read: GitRunner = (folder, args) => {
  const result = spawnSync("git", ["--no-replace-objects", "--no-optional-locks", "-c", "core.fsmonitor=false",
    "-c", "core.hooksPath=/dev/null", "-C", folder, ...args], {
    encoding: "utf8", timeout: engineTimeouts().gitReadMs, maxBuffer: 128 * 1024,
    env: { PATH: process.env.PATH, LANG: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" },
  });
  return !result.error && result.status === 0 ? result.stdout : undefined;
};

export { read as readIsolatedGit };

function checkout(folder: string) {
  const ref = lstatSync(join(folder, ".git"));
  const head = headOf(folder, read), branch = branchOf(folder, read);
  requireFact(ref.isDirectory() && read(folder, ["rev-parse", "--show-toplevel"])?.trim() === folder &&
    head && SHA.test(head) && branch && branch !== "HEAD" &&
    read(folder, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"]) === "", QUARANTINE);
  return { head, branch, checkout: `${ref.dev}:${ref.ino}` };
}

function fileAllowed(p: string) {
  // Exact relative files, never user-controlled pathspecs or permissions/configuration files.
  return p.length <= 240 && p.split("/").every(s => /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(s)) &&
    !/(?:^|\/)(?:AGENTS\.md|CLAUDE\.md|credentials?|secrets?|id_rsa|id_ed25519|config\.json)(?:$|[./])|\.(?:pem|p12|key|pfx)$/i.test(p)
    && !findSecret(p);
}

/** One ordinary commit. --no-renames makes both sides of a rename subject to scope. */
function scopedDiff(lease: NativeLease, head: string): string[] {
  const base = lease.brief.revision;
  requireFact(read(lease.folder, ["rev-list", "--parents", "-n", "1", head])?.trim() === `${head} ${base}`, QUARANTINE);
  const raw = read(lease.folder, ["diff-tree", "--no-commit-id", "--no-renames", "--no-ext-diff", "-r", "--raw", "-z", base, head]);
  requireFact(raw && raw.endsWith("\0"), QUARANTINE);
  const parts = raw.slice(0, -1).split("\0"), changed: string[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    const path = parts[i + 1];
    requireFact(path && lease.brief.scope.includes(path) &&
      /^:(?:100644|000000) (?:100644|000000) [a-f0-9]+ [a-f0-9]+ [AMD]$/.test(parts[i]!), QUARANTINE);
    changed.push(path);
  }
  return changed;
}

function safeTask(brief: string) {
  const line = brief.split("\n").find(l => l.trim()) ?? "";
  if (!line || findSecret(line) || scanStoredText(line) || /[\p{Cc}\p{Cf}]|https?:\/\/|\b(?:bearer|approved?|approval|authori[sz]ed|password|token|secret|cookie|api[-_ ]?key)\b|[\w-]{28,}/iu.test(line)) return "[redacted]";
  return summarizeBrief(line);
}

function begin(ledger: Ledger, t: TodoRow, provider: string, scope: string[], now: number): NativeLease {
  requireFact(provider === "claude" || provider === "codex", NATIVE_USAGE);
  requireFact(scope.length > 0 && scope.length <= 24 && scope.every(fileAllowed), "Use an exact, safe project-relative file scope.");
  requireFact(t.createdBy === "operator" && t.lane === "main" && !t.incidentId && t.orderId && t.startedAt && t.endedAt &&
    ledger.orderById(t.orderId)?.folder === t.folder && ledger.mainTodoOrigin(t.id) === "canonical" &&
    ownWorkOrder(ledger, { orderId: t.orderId, folder: t.folder, from: t.startedAt, to: t.endedAt }), "Only completed operator runs in a canonical checkout are eligible.");
  const facts = ledger.orderFacts(t.orderId);
  requireFact(isReverifyEligible(t) && facts.claim?.status === "ready" && !ledger.openDecisionsForOrder(t.orderId).length &&
    !Object.keys(t.passes).length, "A re-verifiable task with no open decisions or inherited acceptance is required.");
  const git = checkout(t.folder);
  requireFact(facts.headSha === git.head, "Stale revision. Reconcile the checkout before handing off.");
  const last = ledger.verificationsForOrder(t.orderId).at(-1);
  const failingChecks = last?.headSha === git.head ? last.evidence.filter(e => !e.ok && !e.private &&
    e.source === "engine" && e.kind === "check" && /^[a-z0-9-]{1,40}$/.test(e.name) && !findSecret(e.name)).map(e => e.name) : [];
  return {
    folder: t.folder, checkout: git.checkout, branch: git.branch, todoId: t.id, orderId: t.orderId,
    brief: { project: t.project, provider, revision: git.head, scope: [...new Set(scope)], failingChecks,
      task: safeTask(t.brief), expiresAt: now + DAY,
      nextStep: "Work only in these files. Run local checks and leave one local commit for Neo to verify. No publication or deployment." },
  };
}

export function requireCheckout(lease: NativeLease, now: number) {
  requireFact(now < lease.brief.expiresAt, "Handoff expired. Restore the original checkout and cancel.");
  const git = checkout(lease.folder);
  requireFact(git.checkout === lease.checkout && git.branch === lease.branch, QUARANTINE);
  return git.head;
}

interface NativeDeps {
  ledger: Ledger;
  projectFolder(project: string): string | undefined;
  activeFolders(): string[];
  isReverifying?(todo: number): boolean;
}

export function nativeCommand(args: string, deps: NativeDeps, now: number): string {
  const [verb, raw, value, ...paths] = args.split(/\s+/);
  const { ledger } = deps;
  try {
    requireFact(ownsNativeGate(ledger), "Native handoffs require a running Neo writer guard.");
    requireFact(raw && /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw)), NATIVE_USAGE);
    const t = ledger.todoById(Number(raw));
    requireFact(t && /^[\w-][\w.-]*$/.test(t.project) && !findSecret(t.project) &&
      deps.projectFolder(t.project) === t.folder && realpathSync(t.folder) === t.folder, "Unknown or mismatched project.");
    requireFact(!deps.isReverifying?.(t.id), "Verification in progress. Wait for the result.");
    const leases = nativeLeases(ledger);
    const lease = leases.find(l => l.todoId === t.id);
    const save = (next: NativeLease[], event: string, reason: string) => ledger.transaction(() => {
      ledger.setMeta(NATIVE_KEY, next, now);
      ledger.setTodoPaused(t.folder, reason, now);
      ledger.recordEvent(event, { folder: t.folder, orderId: t.orderId, at: now, data: { todoId: t.id } });
    });
    const held = `native handoff #${t.id}`;
    if (verb === "take") {
      requireFact(!ledger.todoPaused(t.folder) && !leases.some(l => overlapsCheckout(l.folder, t.folder)), "Checkout held or already paused.");
      const writers = [...deps.activeFolders(), ...ledger.mainAdmissionOwners().map(x => x.folder)];
      requireFact(!handoffInFlight(t.folder) && !commitFinishInFlight(t.folder) &&
        !writers.some(f => overlapsCheckout(f, t.folder)) && !ledger.listTodos({ folder: t.folder, statuses: ["running"], limit: 1 }).length,
        "Close the existing session or wait for the writer to finish first.");
      const next = begin(ledger, t, value ?? "", paths, now);
      save([...leases, next], "native_take", held);
      return `#${t.id} paused for ${value}. Read the brief locally with tools/native-handoff.ts. Then /native inspect ${t.id}.`;
    }
    requireFact(lease, "No active native handoff for this task.");
    requireFact(t.folder === lease.folder && t.project === lease.brief.project, QUARANTINE);
    const others = leases.filter(l => l !== lease);
    if (verb === "cancel" && !value) {
      const git = checkout(t.folder);
      requireFact(git.checkout === lease.checkout && git.branch === lease.branch && git.head === lease.brief.revision, QUARANTINE);
      save(others, "native_cancel", "native handoff cancelled");
      return "Handoff cancelled at the original revision. Queue remains paused.";
    }
    requireFact(t.orderId === lease.orderId, QUARANTINE);
    const head = requireCheckout(lease, now);
    const files = scopedDiff(lease, head);
    const last = ledger.verificationsForOrder(lease.orderId).at(-1);
    if (verb === "inspect" && !value) {
      if (lease.inspected?.revision !== head) {
        lease.inspected = { revision: head, at: now, afterVerification: last?.id ?? 0 };
        save(leases, "native_inspect", held);
      }
      return `Scoped commit ${head} changes ${files.join(", ")}. Review the diff locally, run /verify ${t.id}, then /native return ${t.id} ${head}.`;
    }
    requireFact(verb === "return" && paths.length === 0, NATIVE_USAGE);
    const seen = lease.inspected;
    requireFact(value === head && seen?.revision === head, "Inspect this exact revision first.");
    const facts = ledger.orderFacts(lease.orderId);
    requireFact(last && last.trigger === "reverify" && last.todoId === t.id && last.folder === t.folder && last.project === t.project &&
      last.id > seen.afterVerification && last.startedAt >= seen.at && last.endedAt >= last.startedAt && last.endedAt <= now &&
      last.headSha === head && last.result === "pass" && last.policyHash && last.policyHash === ledger.acceptedPolicy(t.folder)?.hash &&
      facts.headSha === head && facts.verdict === "ready" && facts.verificationId === last.id,
      `A fresh, passing /verify ${t.id} result is required for the inspected revision.`);
    save(others, "native_return", "native handoff verified");
    return `#${t.id} verified at ${head}. Queue remains paused. Review any pending decisions before /todo resume ${t.project}.`;
  } catch (e) {
    return e instanceof Refusal ? e.message : "Native handoff failed closed. Check the ledger and local checkout.";
  }
}

/** An unrelated, stale or pre-inspection /verify must not settle the original todo. */
export function nativeReverifyHold(ledger: Ledger, t: TodoRow, by: string, now: number): string | undefined {
  if (!ownsNativeGate(ledger)) return;
  try {
    const lease = nativeLeases(ledger).find(l => overlapsCheckout(t.folder, l.folder));
    if (!lease) return;
    requireFact(by === "operator", "Only the operator may verify a native handoff.");
    requireFact(lease.folder === t.folder && lease.todoId === t.id && lease.orderId === t.orderId, QUARANTINE);
    requireFact(lease.inspected, `Use /native inspect ${t.id} before verifying.`);
    requireFact(requireCheckout(lease, now) === lease.inspected.revision, QUARANTINE);
  } catch (e) { return e instanceof Refusal ? e.message : QUARANTINE; }
}
