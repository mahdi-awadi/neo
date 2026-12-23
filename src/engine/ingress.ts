// The customer-work ingress: run a Gemini-authored brief on the company (default project) and
// return its result. Used by the gateway over HTTP. Customer-driven, so risky tools auto-deny.
import { DEFAULT_INGRESS, type NeoConfig } from "../config";
import type { Order } from "../types";
import { runOrder, type RunResult } from "./session-runner";
import { CUSTOMER_CHAT, neoMcpServers, type DispatchDeps } from "./dispatch";
import type { TrustStore } from "./trust";
import { TAINTED_DISALLOWED_TOOLS } from "./tainted-tools";
import { profileDeps } from "./worker-profile";
import type { SpendLabels } from "./spend-sink";
import { faults } from "./fault";
import type { Cause } from "./ledger";
import { CUSTOMER_ENV, CUSTOMER_SANDBOX_REFUSAL, NO_DISPATCHER, customerSandbox, sandboxMissing } from "./customer-session";
import { plainRunError, stopLine, strongerStop, type RunStop } from "./run-stop";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

/** Neo's own repository (this file is `<repo>/src/engine/ingress.ts`): never a customer target (ADR-0093). */
const NEO_REPO = resolve(import.meta.dir, "../..");
import type { SessionLane } from "./lanes";
import type { TodoLauncher, TodoQueue } from "./todo-queue";

/** The title of an ingress brief's thread — fixed, so no customer text reaches the operator's thread list. */
export const INGRESS_TITLE = "ingress brief";

/** Reserved chat id for company runs driven by a customer brief (defined in chats.ts, re-exported by dispatch.ts). */
export { CUSTOMER_CHAT } from "./dispatch";

/** Customer-path trust: a dispatch triggered by a customer brief must NEVER auto-approve risky
 *  tools (firewall: "customer work never auto-approves"), regardless of operator trust. This
 *  inert store makes every dispatched sub-project escalate instead — and ingress denies. */
export function denyAllTrust(): TrustStore {
  return { isTrusted: () => false, setTrust: () => {}, list: () => [], noteProject: () => false };
}

export { TAINTED_DISALLOWED_TOOLS };

/** Env for a TAINTED brief (an alias of the customer env, ADR-0093: one source): Claude Code auto-memory OFF (ADR-0020). The company folder sits in
 *  the /home/neo repo, so auto-memory would load the operator's own MEMORY.md (prod hosts, open
 *  bugs, deals) into a run whose prompt is customer text. Isolation means no history AND no memory. */
export const TAINTED_ENV = CUSTOMER_ENV;

/** The queue handle a customer run holds (ADR-0093): `submit` only. No list, cancel, retry, pause, reorder or
 *  decision answer exists on it, so a customer-driven chief of staff cannot read or steer the operator's queues. */
export function submitOnlyQueue(q: TodoQueue | undefined): TodoQueue | undefined {
  return q ? new Proxy(q, { get: (t, k) => (k === "submit" ? t.submit.bind(t) : undefined) }) : undefined;
}

export type IngressDeps = DispatchDeps & {
  cfg: NeoConfig;
  run?: typeof runOrder;
  now?: () => number;
};

/** The deps an untainted customer-driven run builds its tools from — and that its dispatches inherit,
 *  through the `dispatch` tool's closure. The operator's deps are spread, so every operator-only dep is
 *  stripped here explicitly, for this run and its dispatches. */
export function ingressToolDeps(deps: IngressDeps): DispatchDeps {
  return {
    ...deps, workRoot: deps.cfg.workRoot, trust: denyAllTrust(), dispatchProgressMs: deps.cfg.dispatchProgressMs, dispatchStallMs: (deps.cfg.ingress ?? DEFAULT_INGRESS).stallMs, dispatchGraceMs: deps.cfg.dispatchGraceMs, apiRetryLadderMs: deps.cfg.apiRetryLadderMs, apiRetryJitterFrac: deps.cfg.apiRetryJitterFrac, contextPolicy: deps.cfg.contextPolicy, workers: deps.cfg.workers, models: deps.cfg.models, providers: deps.cfg.providers, workerEnv: deps.cfg.workerEnv, workerShell: (deps.cfg.ingress ?? DEFAULT_INGRESS).workerShell,
    // Customer-driven: dispatches run as source "neo", so strip the operator's standing
    // write approval here explicitly — they keep the fence (ADR-0012).
    governor: undefined,
    // The folders a customer run may never target are named (ADR-0093).
    companyFolder: undefined,
    protectedFolders: [NEO_REPO, deps.neoFolder, deps.companyFolder, deps.registry.getDefault()?.order.folder].filter((f): f is string => !!f),
    // The queue handle can only submit (ADR-0093): no list, cancel, retry, pause or reorder.
    todo: submitOnlyQueue(deps.todo),
    // A customer run never sends or reads project notes (ADR-0043).
    notes: undefined,
    // Nor does it reach the API relay (ADR-0044): keys stay behind operator surfaces.
    tools: undefined,
    // Nor does it speak into a project's session (ADR-0061): that is the operator's own voice.
    projectMessage: undefined,
    // Nor does it search or write the operator's task history (ADR-0067): past work is the operator's.
    history: undefined,
    // Nor does it get the verification hub (WCCA W1, spec §9.1): no `report` tool, no acceptance items.
    verify: undefined,
    // Nor the `what_changed` tool (W2): commits, configs and events of a project are the operator's to read.
    whatChanged: undefined,
    // Nor the telemetry tools (W2 T31, ADR-0087): logs and traces are the operator's to read.
    telemetry: undefined,
    // Nor the deploy tools (W5, ADR-0095): hosts are the operator's; a customer run reaches none.
    deploy: undefined,
    // Nor the `change_set` tool (W6, ADR-0103) or the project graph behind `what_changed`: change-sets are the operator's.
    changesets: undefined,
    whatChangedGraph: undefined,
    // Nor a diagnosis consult or the no-progress detector (W1 §6.7): customer work never spawns a run.
    consult: undefined,
    noProgress: undefined,
    // Nor does it ask the operator (ADR-0093): no decision card, plan card, plan edit or file send. One strip point.
    postDecision: undefined,
    postPlan: undefined,
    editPlan: undefined,
    sendFile: undefined,
    // Every escalation of a customer run is denied; the fence is never approvable on this path.
    askApproval: async () => "deny",
    // A customer run has no dispatcher session: its results go to the operator's notice stream only.
    dispatcher: NO_DISPATCHER,
  };
}

/** The launcher customer todos start with (ADR-0093): the customer chat and the ingress deps, so a queued
 *  customer brief runs fenced exactly as a direct one — never with the operator's deps. `reply` is where the
 *  customer run's lines go (the operator's notice stream). */
export function customerLauncher(base: DispatchDeps, cfg: NeoConfig, reply: DispatchDeps["reply"]): TodoLauncher {
  return { deps: ingressToolDeps({ ...base, cfg, askApproval: async () => "deny", reply }), replyChat: CUSTOMER_CHAT };
}

export class TaintedIsolationUnavailable extends Error {
  constructor() { super("Customer drafting is unavailable with the selected SDK because zero-tool isolation cannot be guaranteed. Switch to Claude to draft this reply."); }
}

export async function runCompanyBrief(
  brief: string,
  deps: IngressDeps,
  opts: { tainted?: boolean } = {},
): Promise<string> {
  // Codex's read-only sandbox still permits tools. Customer-tainted text requires a true
  // zero-tool worker, so do not run or silently fall back to the other operator SDK.
  if (opts.tainted && (deps.cfg.providers?.ownWork ?? "subscription") !== "subscription") {
    throw new TaintedIsolationUnavailable();
  }
  const now = deps.now ?? (() => Date.now());
  const run = deps.run ?? runOrder;
  const company = deps.registry.getDefault();
  if (!company) return "The company is not online right now.";

  // ADR-0093: an untainted customer run has tools, so it runs only on the Claude worker with the OS sandbox. A
  // tainted draft has zero tools and needs neither. Nothing here ever falls back to an unfenced run.
  if (!opts.tainted) {
    const why =
      (deps.cfg.providers?.ownWork ?? "subscription") !== "subscription"
        ? "customer work runs only on the Claude worker with the sandbox"
        : ((deps.customerSandboxCheck ?? sandboxMissing)() ? `${CUSTOMER_SANDBOX_REFUSAL}: ${(deps.customerSandboxCheck ?? sandboxMissing)()}` : undefined);
    if (why) {
      deps.ledger.recordEvent("dispatch_refused", { data: { project: company.name, reason: "customer_fence", text: why } });
      return `Customer work did not run: ${why}.`;
    }
  }

  // A fresh, empty folder of its own per brief (ADR-0093): the run never sits in the company folder, so the CLI's
  // read block and the OS sandbox have nothing of the operator's inside the working directory.
  const scratch = mkdtempSync(join(tmpdir(), "neo-customer-"));
  const order: Order = { id: crypto.randomUUID(), source: "neo", folder: scratch, task: brief, chatId: CUSTOMER_CHAT, createdAt: now() };
  // Engine-started work gets its own root (spec §4.2) — but only an untainted brief, and only with a
  // neutral title: customer text never becomes an operator thread title. A tainted brief is an
  // isolated one-shot with no tools, so it produces nothing to file and stays unrooted.
  const trace = deps.trace;
  const cause: Cause | undefined =
    trace && !opts.tainted
      ? faults.guard("ingress.root", () => trace.root({ origin: "ingress", title: INGRESS_TITLE, project: company.name, folder: company.order.folder }))
      : undefined;
  deps.ledger.recordOrder(order, cause ? { cause } : undefined);
  // ADR-0093: the brief runs in a customer session of its own beside the company, never in it. The
  // company entry is not resumed, saved into, marked running or touched. Tainted briefs register one too.
  const lane: SessionLane = { kind: "read-only", projectFolder: company.order.folder, customer: true };
  const own = deps.registry.add(order, now(), { lane });
  // /kill reaches this session (ADR-0093): its control aborts the run.
  const abort = new AbortController();
  let stopped: RunStop | undefined;
  deps.registry.attachControl(own.id, { followUp: () => {}, interrupt: async (stop) => { stopped = strongerStop(stopped, stop); abort.abort(); }, close: () => abort.abort(), queued: () => 0, active: () => true });

  /** Customer-driven work is never the operator's own turn: booked as background (spec §4.5). */
  const spendLabels: SpendLabels = { source: "ingress", workClass: "background", project: company.name, orderId: order.id };

  let result: RunResult;
  try {
    result = await run(
      order,
      {
        onMessage: (t) => void deps.reply(CUSTOMER_CHAT, t, company.name),
        onEscalation: async () => "deny", // customer-driven work never auto-performs risky actions
        // The instruction check's event (ADR-0094) goes to the ledger, under this order.
        // Only that event: a customer-driven run's other run events never enter the operator's ledger.
        onEvent: (kind, data) => { if (kind === "instruction_files_changed") deps.ledger.recordEvent(kind, { orderId: order.id, folder: company.order.folder, ...(data ? { data } : {}) }); },
        onRateLimit: (info) => deps.usage?.noteRateLimit(info),
      },
      opts.tainted
        // Tainted runs are fully isolated one-shots: no resume (must not see prior company/
        // operator conversation history) and no persisted session id (see below).
        ? profileDeps(deps.cfg, "ingress", { spend: { labels: spendLabels }, disallowedTools: TAINTED_DISALLOWED_TOOLS, env: TAINTED_ENV, blockOutsideWrites: true, abortController: abort })
        : profileDeps(deps.cfg, "ingress", {
            spend: { labels: spendLabels },
            // Never resume: a customer session is always fresh (ADR-0093).
            // The Codex read-only lane cannot attach MCP tools, so the run-level lane is for Claude only.
            ...((deps.cfg.providers?.ownWork ?? "subscription") === "subscription" ? { lane } : {}),
            env: CUSTOMER_ENV,
            blockOutsideWrites: true,
            abortController: abort,
            sandbox: customerSandbox({ cwd: scratch, writable: [scratch], home: homedir() }),
            mcpServers: neoMcpServers(
              ingressToolDeps(deps),
              CUSTOMER_CHAT,
              // BACKGROUND: a customer brief is not the operator's turn — nobody is waiting at the
              // keyboard — so dispatches this run makes stay under the interactive reserve.
              { dispatch: true, workClass: "background", folder: company.order.folder, orderId: order.id, sessionId: own.id, cause: () => cause },
            ),
          }),
    );
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    // An aborted run throws: the operator's own stop is its own outcome, never an error (ADR-0167).
    if (stopped?.by.kind === "operator") return recordStopped(deps.ledger, order, stopped, now(), message);
    deps.ledger.recordOutcome(order.id, "error", message);
    return `The company hit an error: ${plainRunError(message)}`;
  } finally {
    deps.registry.remove(own.id);
    rmSync(scratch, { recursive: true, force: true });
  }

  // Never persist a tainted session id; and a customer session id never becomes the company's
  // (ADR-0093): it is recorded against the customer order only.
  if (result.sessionId && !opts.tainted) {
    deps.ledger.recordSession(order.id, result.sessionId, deps.cfg.providers?.ownWork);
  }
  const requested = strongerStop(stopped, result.stopped);
  if (!result.ok && requested?.by.kind === "operator") return recordStopped(deps.ledger, order, requested, now(), result.summary);
  deps.ledger.recordOutcome(order.id, result.ok ? "done" : "error", result.summary ?? "");
  return plainRunError(result.summary ?? "") || (result.ok ? "Done." : "The company couldn't complete that.");
}

/** The end of a customer run the operator stopped: the raw text stays in the ledger (ADR-0167). */
function recordStopped(ledger: IngressDeps["ledger"], order: Order, stop: RunStop, now: number, raw: string): string {
  const line = stopLine(stop, now);
  ledger.recordOutcome(order.id, "stopped", line);
  // Only an SDK diagnostic: a customer run's own text stays out of the operator's ledger.
  if (plainRunError(raw) !== raw) ledger.recordEvent("run_stopped", { orderId: order.id, folder: order.folder, data: { error: raw } });
  return line;
}
