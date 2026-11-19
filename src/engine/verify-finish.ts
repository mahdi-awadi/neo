// The verify finish (WCCA W1, spec 2026-11-06-wcca-w1-verified-done.md §3.9 and §6.3, ADR-0085): the per-run
// controller dispatch calls, shaped like the commit finish (ADR-0037). One per run. It decides, with
// deterministic code only, whether a settled run is asked for a report, asked to fix a failed verification,
// or closed; it answers the Claude Stop hook; and at the run's end it assigns the verdict (`assignVerdict`).
//
// Every path fails closed: a verification that throws, a missing claim or an unreadable HEAD never produces
// `pass`/`ready`. `atStop` never throws (a hook must not break the session).
import { join } from "node:path";
import { agreedRequired, type AcceptanceItem } from "./acceptance";
import type { AcceptanceMinSize } from "./verify-cfg";
import { ORDER_SIZES } from "./order-size";
import type { WorkClass } from "./budget";
import { REPORT_FINISH } from "./brief-sections";
import type { LaneKind } from "./lanes";
import type { OrderSize } from "./order-size";
import { assignVerdict, type Claim, type OrderVerdict, type RunEnd, type Verification, type VerificationTrigger, type WorkKind } from "./verdict";
import { failureBrief, type Awaitable } from "./verify";
import type { VerifyHub } from "./verify-hub";
import type { Frozen } from "./verify-policy";

export interface VerifyFinishCtx {
  order: {
    id: string; folder: string; repoFolder: string; project: string; brief: string; size: OrderSize;
    workKind: WorkKind; todoId?: number; laneKind?: LaneKind;
  };
  mode: "observe" | "enforce";
  frozen: Frozen;
  baseSha?: string;
  /** The todo's items. A function is read at each verification (ADR-0115 1.7: items a worker adds during the run count). */
  acceptance: AcceptanceItem[] | (() => AcceptanceItem[]);
  /** ADR-0115 decision 4: the contract rule for this order (`acceptance.minSize` and `lateCounts`). Absent: off. */
  contract?: { minSize: AcceptanceMinSize; lateCounts: boolean };
  provider: "claude" | "codex";
  /** W2: the order's find-the-bug flag, decided once at the order's start (never read live again). */
  bug?: boolean;
  checkRetries: number;
  /** Set when the Stop hook is on for this run (enforce + Claude + `stopHook`): it owns the retries. */
  stopHook?: { maxContinues: number };
}

export type VerifyFinishVerdict = { verdict: OrderVerdict; reason: string; unavailable?: true };

export interface VerifyFinish {
  /** Enforce, at a settled finish after the commit finish: the follow-up to send into the same session, or
   *  undefined → close the run. Observe: always undefined, at once. When a turn is in flight as it returns
   *  (a follow-up arrived while it verified) the result is only recorded and undefined is returned: the
   *  caller must then keep the run open (the next settle verifies again). */
  atSettle(): Promise<{ brief: string; why: "report_missing" | "verification_failed" } | undefined>;
  /** The Claude Stop hook (enforce + stopHook): a block reason, or undefined to let the turn stop. Never throws. */
  atStop(input: { backgroundTasks: number; stopHookActive: boolean }): Promise<string | undefined>;
  /** True while a verification runs or waits for a slot: dispatch holds the stall clock. */
  busy(): boolean;
  /** After the run. Enforce: the verdict from the last verification. Observe: starts the background
   *  verification and returns its promise. */
  end(run: RunEnd): Promise<{
    verdict?: VerifyFinishVerdict;
    claim?: Claim; last?: Verification; headSha?: string;
    observe?: Promise<{ verdict?: VerifyFinishVerdict; last?: Verification }>;
  }>;
}

export interface VerifyFinishDeps {
  hub: VerifyHub;
  headOf: (folder: string) => Awaitable<string | undefined>;
  /** Dispatch's facts at call time: a reason the finish must not act (wrap-up sent, draining, checkpoint
   *  armed, plan watch, blocked on the operator, an open decision of this order). */
  skip: () => RunEnd | undefined;
  now: () => number;
  /** Order-scoped event (`verify_started`, `stop_hook_error`) into the ledger. */
  event: (kind: string, data: Record<string, unknown>) => void;
  /** True while a turn is in flight (a follow-up arrived): a result is kept but not acted on. Absent → false. */
  inFlight?: () => boolean;
  /** Is the run folder's tree free of own uncommitted changes? undefined/absent → not clean (fail closed). */
  treeClean?: (folder: string) => boolean | undefined;
  /** The paths this run changed since its start (dispatch's fact). Only these block as "uncommitted changes". */
  ownPaths?: (folder: string) => string[] | undefined;
  /** The dispatch's work class, passed to the hub (a background one is held by the budget reserve). */
  workClass?: WorkClass;
  signal?: AbortSignal;
}

const SUCCESS: ReadonlyArray<Claim["status"]> = ["ready", "no_change_needed"];
const isSuccess = (c: Claim | undefined): c is Claim => c !== undefined && SUCCESS.includes(c.status);

/** A `blocked` result the worker can fix itself (uncommitted work, missing captures or compat, an app that does not
 *  start for the tester: its code may be the cause, ADR-0115 decision 9). A review that did not run is `unavailable`.
 *  Policy blocks ("no checks declared", "policy not accepted") are the operator's, not the worker's. */
const WORKER_FIXABLE = /^(uncommitted changes|missing evidence|tester unavailable: the app did not start)/;

/** Does this result earn a follow-up with the failing evidence? */
export function workerFixable(v: Verification): boolean {
  return v.result === "fail" || (v.result === "blocked" && WORKER_FIXABLE.test(v.reason));
}

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function createVerifyFinish(ctx: VerifyFinishCtx, deps: VerifyFinishDeps): VerifyFinish {
  const { order } = ctx;
  const hub = deps.hub;
  let running = 0;
  let reportSent = false;
  let failureSends = 0;
  let stopBlocks = 0;
  let stopErrored = false;
  let last: Verification | undefined;

  // Revision reads may use the isolated asynchronous Git adapter. They are work too:
  // hold the same busy signal as verification so dispatch's stall clock cannot expire mid-read.
  async function readHead(): Promise<string | undefined> {
    running++;
    try { return await deps.headOf(order.folder); }
    finally { running--; }
  }

  /** One verification through the hub. Counted as busy while it runs. A throw is turned into undefined
   *  (the caller treats "no verification" as not verified). */
  async function runVerify(trigger: VerificationTrigger, claim: Claim, pin?: { endHead: string; endClean: boolean }): Promise<Verification | undefined> {
    running++;
    try {
      const own = deps.ownPaths?.(order.folder);
      const acceptance = typeof ctx.acceptance === "function" ? ctx.acceptance() : ctx.acceptance;
      const doneContract = contractOf(acceptance);
      const v = await hub.verify({
        orderId: order.id, ...(order.todoId !== undefined ? { todoId: order.todoId } : {}), project: order.project,
        folder: order.folder, repoFolder: order.repoFolder, workKind: order.workKind, size: order.size,
        ...(order.laneKind ? { laneKind: order.laneKind } : {}), brief: order.brief, claim,
        ...(ctx.bug !== undefined ? { bug: ctx.bug } : {}),
        ...(ctx.baseSha ? { baseSha: ctx.baseSha } : {}), frozen: ctx.frozen, acceptance, trigger,
        ...(doneContract ? { doneContract } : {}),
        evidenceInbox: join(order.folder, ".neo", "evidence", order.id.slice(0, 8)),
        ...(deps.signal ? { signal: deps.signal } : {}),
        ...(deps.workClass ? { workClass: deps.workClass } : {}),
        ...(own ? { ownPaths: own } : {}),
        ...(pin ? { endHead: pin.endHead, endClean: pin.endClean } : {}),
      });
      last = v;
      return v;
    } finally {
      running--;
    }
  }

  /** The done contract's facts for `verify` (ADR-0115): on at or above `minSize`; late items count only with `lateCounts`. */
  function contractOf(items: AcceptanceItem[]): { required: boolean; agreed: number; noTodo?: true } | undefined {
    const c = ctx.contract;
    if (!c) return undefined;
    const required = c.minSize !== "off" && ORDER_SIZES.indexOf(order.size) >= ORDER_SIZES.indexOf(c.minSize);
    const agreed = c.lateCounts ? items.filter((i) => i.kind !== "info").length : agreedRequired(items);
    return { required, agreed, ...(required && order.todoId === undefined ? { noTodo: true as const } : {}) };
  }

  const retriesLeft = (): boolean => failureSends < ctx.checkRetries;

  return {
    async atSettle() {
      if (ctx.mode !== "enforce") return undefined;
      try {
        if (deps.skip()) return undefined;
        const claim = hub.latestClaim(order.id);
        if (!claim) {
          if (reportSent || !hub.cfg().reportFinish) return undefined;
          reportSent = true;
          return { brief: REPORT_FINISH, why: "report_missing" };
        }
        if (!isSuccess(claim)) return undefined;

        deps.event("verify_started", { headSha: await readHead() ?? "", claim: claim as unknown as Record<string, unknown> });
        let v = await runVerify("settle", claim);
        if (!v) return undefined;
        // The head moved while it verified: verify the new head, up to staleRetries; still moving → close (stale).
        for (let n = 0; v.result === "pass" && n < hub.cfg().staleRetries; n++) {
          const now = await readHead();
          if (!now || now === v.headSha) break;
          const again = await runVerify("stale", claim);
          if (!again) return undefined;
          v = again;
        }
        if (deps.inFlight?.()) return undefined; // kept as a row, not acted on; the next settle verifies again
        // With the Stop hook working, it owns the retry loop: no follow-up of our own.
        if (ctx.stopHook && !stopErrored) return undefined;
        if (workerFixable(v) && retriesLeft()) {
          failureSends++;
          return { brief: failureBrief(v, { n: failureSends, of: ctx.checkRetries }, hub.cfg()), why: "verification_failed" };
        }
        return undefined;
      } catch {
        return undefined; // fail closed: `end` finds no pass
      }
    },

    async atStop(input) {
      try {
        if (ctx.mode !== "enforce" || !ctx.stopHook) return undefined;
        if (input.backgroundTasks > 0) return undefined;
        if (deps.skip()) return undefined;
        const claim = hub.latestClaim(order.id);
        if (!isSuccess(claim)) return undefined;
        if (stopBlocks >= ctx.stopHook.maxContinues) return undefined;
        const v = await runVerify("stop", claim);
        if (!v || !workerFixable(v)) return undefined;
        stopBlocks++;
        return failureBrief(v, { n: stopBlocks, of: ctx.stopHook.maxContinues }, hub.cfg());
      } catch (e) {
        stopErrored = true;
        try { deps.event("stop_hook_error", { error: errMsg(e) }); } catch { /* the hook never throws */ }
        return undefined;
      }
    },

    busy: () => running > 0,

    async end(run) {
      const claim = hub.latestClaim(order.id);
      const headNow = await readHead();
      const treeClean = deps.treeClean?.(order.folder) === true;
      // A settled success with no readable HEAD cannot be tied to a revision: never `ready` (fail closed).
      const headUnreadable = (l: Verification | undefined): VerifyFinishVerdict | undefined =>
        !headNow && run.kind === "settled" && isSuccess(claim) && l?.result === "pass"
          ? { verdict: "blocked", reason: "HEAD unreadable after verification", unavailable: true }
          : undefined;
      const input = (l: Verification | undefined) => ({
        end: run, ...(claim ? { claim } : {}), ...(l ? { last: l } : {}), ...(headNow ? { headNow } : {}), treeClean,
      });

      if (ctx.mode === "enforce") {
        const verdict = headUnreadable(last) ?? assignVerdict(input(last));
        return { ...(verdict ? { verdict } : {}), ...(claim ? { claim } : {}), ...(last ? { last } : {}), ...(last?.headSha || headNow ? { headSha: last?.headSha ?? headNow } : {}) };
      }

      // Observe: head and tree are read now; one verification runs in the background, after the run closed.
      if (run.kind === "no_task_end") return { ...(claim ? { claim } : {}) };
      const observe = (async (): Promise<{ verdict?: VerifyFinishVerdict; last?: Verification }> => {
        let l: Verification | undefined;
        if (isSuccess(claim)) {
          try { l = await runVerify("observe", claim, headNow ? { endHead: headNow, endClean: treeClean } : undefined); } catch { l = undefined; }
        }
        const verdict = headUnreadable(l) ?? assignVerdict(input(l));
        return { ...(verdict ? { verdict } : {}), ...(l ? { last: l } : {}) };
      })();
      return { ...(claim ? { claim } : {}), observe };
    },
  };
}
