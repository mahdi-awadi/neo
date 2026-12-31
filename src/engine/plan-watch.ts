/** Plan watch (ADR-0036): a running worker that writes a BIG plan is held at it until the operator's
 *  Approve & build. The watch follows the run's own tool calls: when a Write or Edit to a plan path
 *  succeeds, the plan is registered and its card sent at once (`notePlanWritten`). A plan with gate
 *  `approval` that is not approved yet holds the worker: the governor hook's steer (ADR-0021's seam)
 *  denies every tool call except reads, Neo's own tools and edits to plan files, and tells it to
 *  STOP. The hold lifts by itself once the plan is no longer awaiting (approved, dropped, revised
 *  into a small plan). Deterministic: file, ledger and config only.
 *  Order sizes (ADR-0072): `mayHold` false (a quick run) registers and sends a plan but never holds;
 *  `plans()` and `approvedHeld()` tell the size guard whether a plan waits and when plan first ends. */
import { existsSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import type { PlanRow } from "./ledger";
import { classifyPlan } from "./plan-gate";
import { notePlanWritten, planState, readPlan, type PlanDeps, type PlanRun } from "./plans";
import { faults } from "./fault";

/** Tools that write a file, and the input field naming it. */
export const WRITE_TOOLS: Record<string, string> = { Write: "file_path", Edit: "file_path", MultiEdit: "file_path", NotebookEdit: "notebook_path" };

/** Tools that only read: a held worker may still look around (and tidy its todo list). */
export const READ_TOOLS = new Set(["Read", "Glob", "Grep", "NotebookRead", "ListMcpResources", "ReadMcpResource", "TodoWrite", "WebSearch"]);

export interface PlanWatch {
  /** Engine-only successful plan edit, relative to the run folder. */
  written(path: string, content?: string, previous?: string | null): void;
  steerAction(access: "read" | "plan" | "control" | "work"): string | undefined;
  onToolUse(id: string | undefined, tool: string, input: unknown, shellFolder?: string): void;
  onToolResult(id: string | undefined, isError: boolean): void;
  /** The STOP reason while the worker is held, else undefined (no opinion). */
  steer(tool: string, input: unknown, call?: { id?: string; shellFolder?: string }): string | undefined;
  /** The path of the plan the worker is held at, else undefined (ADR-0052: dispatch reads it). */
  held(): string | undefined;
  /** Settles when every card this watch started posting has landed (or failed). */
  settled(): Promise<void>;
  /** The plan ids this watch registered, in the order first seen. */
  plans(): number[];
  /** The plan paths this watch registered (relative to the folder), for the run end's flush. */
  paths(): string[];
  /** A plan this watch held is now approved, executing or done (ADR-0072: plan first ends). */
  approvedHeld(): boolean;
}

export function createPlanWatch(
  deps: PlanDeps,
  /** The run as it is now (its cause moves with each turn). */
  run: () => PlanRun,
  opts: {
    onHold?: (plan: PlanRow) => void;
    /** Fires once per hold. */
    onRelease?: (planId: number) => void;
    /** A private facade enforces every outstanding hold, even without card delivery. */
    privateWorkspace?: boolean;
    now?: () => number;
    mayHold?: () => boolean;
    stream?: () => boolean;
  } = {},
): PlanWatch {
  const now = opts.now ?? Date.now;
  const pending = new Map<string, { path: string; content?: string; previous?: string | null }>();
  const hooked = new Set<string>(); // ids the governor hook read from its shell folder (bounded; dropped on the result)
  const inFlight = new Set<Promise<unknown>>();
  let held: number | undefined; // the plan id the worker is held on
  const privateHolds = new Set<number>();
  const registered: number[] = []; // every plan id this watch registered
  const registeredPaths = new Set<string>();
  const everHeld = new Set<number>(); // every plan id this watch held

  /** `file` as a plan path relative to the run's folder, else undefined. */
  const planPath = (file: unknown, shellFolder?: string): string | undefined => {
    if (typeof file !== "string" || !file) return undefined;
    const folder = run().folder;
    // A relative path starts in the shell's folder (ADR-0092).
    const rel = relative(folder, resolve(shellFolder ?? folder, file));
    if (!rel || rel.startsWith("..") || rel.startsWith(sep)) return undefined;
    return deps.cfg.paths.some((g) => new Bun.Glob(g).match(rel)) ? rel : undefined;
  };

  const writtenPath = (tool: string, input: unknown, shellFolder?: string): string | undefined => {
    const field = WRITE_TOOLS[tool];
    return field && input && typeof input === "object" ? planPath((input as Record<string, unknown>)[field], shellFolder) : undefined;
  };

  const expectedWrite = (path: string, tool: string, input: unknown) => {
    const fields = input as Record<string, unknown>;
    const folder = run().folder;
    const current = (deps.readPlan ?? readPlan)(folder, path, deps.cfg.maxBytes);
    const previous = current ?? (!deps.readPlan && !existsSync(resolve(folder, path)) ? null : undefined);
    if (tool === "Write" && typeof fields.content === "string") return { path, content: fields.content, previous };
    if (tool === "Edit" && typeof fields.old_string === "string" && fields.old_string && typeof fields.new_string === "string") {
      if (current?.includes(fields.old_string)) {
        const occurrences = current.split(fields.old_string);
        if (fields.replace_all === true || occurrences.length === 2) return { path, content: occurrences.join(fields.new_string), previous };
      }
    }
    return { path };
  };

  /** Still waiting for the operator: sent or unsent, gate `approval`. */
  const awaiting = (p: PlanRow): boolean => p.gate === "approval" && (planState(p) === "awaiting" || p.status === "draft");

  /** The worker is no longer held: clear the hold and tell the owner once. Never called when nothing is held. */
  const release = (): void => {
    const id = held;
    if (id === undefined) return;
    held = undefined;
    privateHolds.delete(id);
    faults.guard("planWatch.onRelease", () => opts.onRelease?.(id));
  };

  const written = (path: string, content?: string, previous?: string | null): void => {
    const noted = notePlanWritten(deps, run(), path, { stream: opts.stream?.() ?? true, mayHold: opts.mayHold?.() ?? true, now: now(), writtenContent: content, previousContent: previous });
    if (!noted) return;
    let plan = noted.plan;
    if (!registered.includes(plan.id)) registered.push(plan.id);
    registeredPaths.add(path);
    // A superseded or deferred delivery has no authority over the latest hold.
    // The private facade also keeps the hold when posting the current version fails.
    const track = noted.sent
      .then((landed) => {
        if (landed || held !== plan.id || opts.privateWorkspace || noted.deferredForPost) return;
        const row = deps.ledger.planById(plan.id);
        if (!row || row.exactSha256 !== plan.exactSha256 || row.source !== plan.source) return;
        release();
        if (row?.heldAt !== undefined) deps.ledger.upsertPlan({ ...row, heldAt: undefined });
        deps.ledger.recordEvent("plan_hold_released", { folder: plan.folder, data: { planId: plan.id, path: plan.path, reason: "card not posted" } });
      })
      .finally(() => inFlight.delete(track));
    inFlight.add(track);
    if (awaiting(plan) && (opts.mayHold?.() ?? true)) {
      plan = deps.ledger.transaction(() => {
        const row = plan.heldAt === undefined ? deps.ledger.upsertPlan({ ...plan, heldAt: now() }) : plan;
        deps.ledger.recordEvent("plan_held", { folder: row.folder, orderId: run().orderId, data: { project: row.project, planId: row.id, path: row.path } });
        return row;
      });
      held = plan.id;
      if (opts.privateWorkspace) privateHolds.add(plan.id);
      everHeld.add(plan.id);
      faults.guard("planWatch.onHold", () => opts.onHold?.(plan));
    } else {
      if (held === plan.id) release();
      privateHolds.delete(plan.id);
    }
  };

  /** Resolve the active hold from the ledger. Private holds remain enforceable in turn. */
  const holding = (): PlanRow | undefined => {
    if (held !== undefined) {
      const current = deps.ledger.planById(held);
      if (current && awaiting(current)) return current;
      release();
    }
    for (const id of privateHolds) {
      const next = deps.ledger.planById(id);
      if (next && awaiting(next)) {
        held = id;
        faults.guard("planWatch.onHold", () => opts.onHold?.(next));
        return next;
      }
      privateHolds.delete(id);
    }
  };

  const steerAction = (access: "read" | "plan" | "control" | "work"): string | undefined => {
    const plan = holding();
    return plan && access === "work" ? stopReason(deps, plan, opts.privateWorkspace && plan.sentSha256 !== plan.sha256) : undefined;
  };

  return {
    written(path, content, previous) {
      faults.guard("planWatch.written", () => {
        const own = planPath(path);
        if (own) written(own, content, previous);
      });
    },
    steerAction(access) {
      return faults.guard("planWatch.steer", () => steerAction(access));
    },
    onToolUse(id, tool, input, shellFolder) {
      if (id && hooked.has(id)) return; // the hook already read this call from its own shell folder: that reading wins
      const path = writtenPath(tool, input, shellFolder);
      if (path && id) pending.set(id, expectedWrite(path, tool, input));
    },
    onToolResult(id, isError) {
      if (id) hooked.delete(id);
      const write = id ? pending.get(id) : undefined;
      if (!id || write === undefined) return;
      pending.delete(id);
      if (!isError) faults.guard("planWatch.written", () => written(write.path, write.content, write.previous));
    },
    steer(tool, input, call) {
      // Never throws: a throw here would also skip the context checkpoint's steer for this call.
      return faults.guard("planWatch.steer", () => {
        if (call?.id) {
          // The hook's reading of the call replaces the stream's (which may have come first with the project folder).
          hooked.add(call.id);
          if (hooked.size > 256) hooked.delete(hooked.values().next().value!);
          const own = writtenPath(tool, input, call.shellFolder);
          if (own) pending.set(call.id, expectedWrite(own, tool, input));
          else pending.delete(call.id);
        }
        return steerAction(READ_TOOLS.has(tool) ? "read" : tool.startsWith("mcp__neo__") ? "control" : writtenPath(tool, input, call?.shellFolder) ? "plan" : "work");
      });
    },
    held() {
      return faults.guard("planWatch.held", () => holding()?.path);
    },
    async settled() {
      while (inFlight.size) await Promise.all([...inFlight]);
    },
    plans() {
      return [...registered];
    },
    paths() {
      return [...registeredPaths];
    },
    approvedHeld() {
      return faults.guard("planWatch.approvedHeld", () =>
        [...everHeld].some((id) => {
          const s = deps.ledger.planById(id)?.status;
          return s === "approved" || s === "executing" || s === "done";
        }),
      ) ?? false;
    },
  };
}

/** What a held worker is told on every denied call. */
function stopReason(deps: PlanDeps, plan: PlanRow, unposted = false): string {
  let why = "";
  try {
    why = classifyPlan((deps.readPlan ?? readPlan)(plan.folder, plan.path, deps.cfg.maxBytes) ?? "", deps.cfg).reasons.join("; ");
  } catch {
    why = "";
  }
  return (
    `STOP — ${plan.path} is a big plan${why ? ` (${why})` : ""}: it needs the operator's approval before any implementation. ` +
    (unposted ? "Neo still needs to send this version's review card. " : "Its card is with the operator now. ") +
    "Do not build or change code. End your turn now with a one-line summary of the plan. " +
    "Approve & build resumes you to build it; Changes sends you their notes to revise the plan."
  );
}
