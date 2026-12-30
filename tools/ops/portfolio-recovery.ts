import { deepStrictEqual, ok } from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createMeter } from "../../src/engine/budget";
import { raiseOperatorDecision, type DispatchDeps } from "../../src/engine/dispatch";
import { recoverInterruptedDispatches } from "../../src/engine/dispatch-report";
import { DEFAULT_LANES_CFG } from "../../src/engine/lanes";
import { openLedger, type Ledger } from "../../src/engine/ledger";
import { createRegistry } from "../../src/engine/registry";
import type { RunHandlers, RunResult } from "../../src/engine/session-runner";
import { createTodoQueue, MANUAL_PAUSE_REASON } from "../../src/engine/todo-queue";
import { openTrustStore } from "../../src/engine/trust";
import { cleanHead, initFixtureRepo } from "../bench/portfolio/git-fixture";
import { vault } from "./vault";

type Size = 1 | 3 | 10;
const scope = "portfolio.dev";
const question = "Approve the sensitive fixture decision?";
const answer = "Proceed";
const deadlineMs = 20_000;

function fixture(projects: Size) {
  const names = Array.from({ length: projects }, (_, i) => "P" + String(i + 1).padStart(2, "0"));
  const first = names[0]!;
  return {
    names, first,
    tasks: [
      { project: first, kind: "completed" }, { project: first, kind: "decision" },
      ...names.map((project, i) => ({ project, kind: i === 1 ? "effect" : "interrupted" })),
      ...names.map(project => ({ project, kind: "queued" })),
    ].map((task, i) => ({ ...task, id: i + 1, brief: `sensitive fixture ${task.kind} for ${task.project}` })),
  };
}

async function observe(label: string, predicate: () => boolean, timeout = deadlineMs) {
  const deadline = performance.now() + timeout;
  while (!predicate()) {
    if (performance.now() > deadline) throw Error(`Timed out observing fixture ${label}`);
    await Bun.sleep(5);
  }
}

function createHarness(ledger: Ledger, workRoot: string) {
  const registry = createRegistry();
  const starts: Array<{ id: number; orderId: string; folder: string; handlers: RunHandlers; finish(): void }> = [];
  const active = new Set<string>();
  let peakWorkers = 0;
  let permitEffect = false;
  const deps: DispatchDeps = {
    ledger, registry, workRoot, trust: openTrustStore(":memory:"),
    meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    dispatchProgressMs: 0, dispatchStallMs: 0, reply() {},
    askApproval: async () => permitEffect ? "allow" : "deny",
  };
  const queue = createTodoQueue({
    ledger, registry, onFailure: () => "continue", retryBackoffMs: () => [1],
    lanes: () => ({ ...DEFAULT_LANES_CFG, worktreeRoot: join(workRoot, "..", "lanes") }),
    dispatchOpts: {
      start(order, handlers, options) {
        const todo = ledger.todoByOrder(order.id);
        ok(todo && !active.has(order.folder), "Only one fixture worker may own a project");
        active.add(order.folder);
        peakWorkers = Math.max(peakWorkers, active.size);
        const { promise, resolve } = Promise.withResolvers<RunResult>();
        const sessionId = `fixture-${order.id}`;
        starts.push({ id: todo.id, orderId: order.id, folder: order.folder, handlers, finish() {
          active.delete(order.folder);
          handlers.onEvent?.("worker_context_launch", {
            sdkSessionId: sessionId, provider: options?.provider ?? "subscription", model: options?.model,
            effort: options?.effort, orderSize: options?.orderSize, contextTokens: options?.contextTokens,
          });
          resolve({ ok: true, sessionId, summary: outcome(todo.id, todo.project), costUsd: 0 });
        } });
        return { done: promise, active: () => active.has(order.folder), closed: () => false, close() {},
          followUp() {}, queued: () => 0, interrupt: async () => {} };
      },
    },
  });
  queue.setLauncher(() => ({ deps, replyChat: 1 }));
  return { deps, queue, starts, peakWorkers: () => peakWorkers, permit: () => { permitEffect = true; } };
}

function outcome(id: number, project: string) {
  return `Sensitive fixture completion ${project} #${id}`;
}

function snapshot(ledger: Ledger, workRoot: string, projects: Size) {
  const { names } = fixture(projects);
  return {
    todos: ledger.listTodos({}).sort((a, b) => a.id - b.id),
    pauses: names.map(project => ledger.todoPaused(join(workRoot, project)) ?? null),
    decisions: ledger.listTodos({ statuses: ["waiting"] }).map(row => ledger.decisionById(row.waitingOn!)),
  };
}

async function intake(root: string, projects: Size) {
  const workRoot = join(root, "repos");
  const ledger = openLedger(join(root, "intake.db"));
  const { names, first, tasks } = fixture(projects);
  const h = createHarness(ledger, workRoot);
  for (const task of tasks) {
    const admission = await h.queue.submit({ project: task.project, brief: task.brief, size: "standard",
      workClass: task.kind === "queued" ? "background" : "interactive" }, h.deps, 1);
    deepStrictEqual(ledger.todoById(task.id)?.project, task.project, "Accepted todo's project");
    if (task.kind === "completed" || task.kind === "decision" || task.kind === "effect") {
      await observe(`${task.kind} worker start (${admission})`, () => h.starts.some(run => run.id === task.id), 5_000);
      const run = h.starts.find(run => run.id === task.id)!;
      if (task.kind === "effect") {
        h.permit();
        deepStrictEqual(await run.handlers.onEscalation("sensitive fixture effect"), "allow");
        continue; // Do not return an effect result to the engine before the cut.
      }
      if (task.kind === "decision") {
        ledger.setOrderStart(run.orderId, { verifyMode: "enforce" });
        await raiseOperatorDecision(h.deps, { project: first, folder: run.folder, orderId: run.orderId,
          question, options: [answer, "Stop"], chatId: 1 });
      }
      run.finish();
      const status = task.kind === "decision" ? "waiting" : "done";
      await observe(status, () => ledger.todoById(task.id)?.status === status);
    }
  }
  h.queue.pause(first);
  await h.queue.pump();
  await observe("all interrupted workers", () => h.starts.length >= projects + 2);
  const before = snapshot(ledger, workRoot, projects);
  const expected = tasks.map(task => [task.id, task.project, join(workRoot, task.project),
    task.kind === "completed" ? "done" : task.kind === "decision" ? "waiting" : task.kind === "queued" ? "queued" : "running", 0]);
  deepStrictEqual(before.todos.map(t => [t.id, t.project, t.folder, t.status, t.attempts]), expected);
  deepStrictEqual(before.decisions.map(d => d?.status), ["open"]);
  deepStrictEqual(before.pauses.map(p => p?.reason ?? null), names.map(name => name === first ? MANUAL_PAUSE_REASON : null));
  deepStrictEqual(h.starts.map(r => [r.id, r.folder]), tasks.filter(t => t.kind !== "queued").map(t => [t.id, join(workRoot, t.project)]));
  writeFileSync(join(root, "intake.json"), JSON.stringify({ before, peakWorkers: h.peakWorkers() }));
  // Publish readiness only after durable queue state has been observed. The parent
  // kills this process while its scripted workers still have unresolved results.
  writeFileSync(join(root, "ready"), "");
  await Bun.sleep(deadlineMs * 2);
}

function countStates(ledger: Ledger) {
  const states: Record<string, number> = {};
  for (const row of ledger.listTodos({})) states[row.status] = (states[row.status] ?? 0) + 1;
  return states;
}

async function recover(root: string, projects: Size) {
  const workRoot = join(root, "repos");
  const ledger = openLedger(join(root, "restored", "ledger.db"));
  const { names, first, tasks } = fixture(projects);
  const heads = new Map(names.map(project => [project, cleanHead(join(workRoot, project))]));
  const { before: previous, peakWorkers } = await Bun.file(join(root, "intake.json")).json() as {
    before: ReturnType<typeof snapshot>; peakWorkers: number;
  };
  ok(JSON.stringify(snapshot(ledger, workRoot, projects)) === JSON.stringify(previous),
    "Restored todo, pause and decision identities must match the checkpoint");
  const before = countStates(ledger);
  const h = createHarness(ledger, workRoot);
  const start = performance.now();
  const bootAt = Date.now();
  deepStrictEqual(recoverInterruptedDispatches(ledger, { now: bootAt, windowMs: 60_000 }), projects);
  deepStrictEqual(h.queue.recover({ now: bootAt }), projects);
  deepStrictEqual(h.queue.recover({ now: bootAt }), 0, "A second recovery is idempotent");
  deepStrictEqual(h.queue.releaseOrphans(), { resumed: [], cancelled: [] });
  const recoverMs = performance.now() - start;
  const decision = previous.decisions[0]!;
  const heldEffects = tasks.filter(task => task.kind === "effect");
  const restarted = tasks.filter(task => task.kind === "interrupted");
  deepStrictEqual(heldEffects.map(task => ledger.todoById(task.id)?.failure), heldEffects.map(() => "effect_unknown"));
  deepStrictEqual(restarted.map(task => ledger.todoById(task.id)?.attempts), restarted.map(() => 1));
  await h.queue.pump();
  ok(h.starts.every(run => run.folder !== join(workRoot, first)), "Manual pause survives boot");
  deepStrictEqual(ledger.todosWaitingOn(decision.id).map(t => t.id), [2], "Decision stays parked while outstanding");
  ok(ledger.resolveDecision(decision.id, answer, Date.now(), { via: "web" }), "Resolve the exact restored decision");
  h.queue.decisionAnswered(decision.id, question, answer);
  h.queue.resume(first);

  const expected = tasks.filter(task => task.kind !== "completed" && task.kind !== "effect");
  const completed = new Set<string>();
  const drainStarted = performance.now();
  while (completed.size < expected.length) {
    await h.queue.pump();
    await observe("next worker", () => h.starts.length > completed.size);
    for (const run of h.starts) {
      if (completed.has(run.orderId)) continue;
      completed.add(run.orderId);
      run.finish();
    }
  }
  await observe("terminal queue rows", () => ledger.listTodos({ statuses: ["running", "queued", "retry", "waiting"] }).length === 0);
  deepStrictEqual(h.starts.map(r => [r.id, r.folder]).sort((a, b) => Number(a[0]) - Number(b[0])),
    expected.map(t => [t.id, join(workRoot, t.project)]), "Each permitted task ran exactly once in its project");
  for (const task of tasks) {
    const row = ledger.todoById(task.id)!;
    deepStrictEqual([row.status, row.attempts], [task.kind === "effect" ? "failed" : "done", task.kind === "interrupted" ? 1 : 0]);
    if (row.status === "done") {
      deepStrictEqual(row.result, outcome(task.id, task.project));
      const { baseSha, headSha } = ledger.orderFacts(row.orderId!);
      deepStrictEqual([baseSha, headSha], [heads.get(task.project), heads.get(task.project)], "Run revisions belong to the exact checkout");
    }
    const priorOrder = previous.todos[task.id - 1]?.orderId;
    if (task.kind === "completed" || task.kind === "effect") deepStrictEqual(row.orderId, priorOrder, "No replay");
    else ok(row.orderId && row.orderId !== priorOrder, "New attempt's order identity");
  }
  return {
    before, after: { failed: 0, ...countStates(ledger) }, restoredExactly: true, projectIsolation: true,
    attempts: { before: projects + 2, after: h.starts.length, restarted: restarted.length, heldEffects: heldEffects.length },
    peakWorkers: Math.max(h.peakWorkers(), peakWorkers),
    timings: { recoverMs, drainMs: performance.now() - drainStarted },
  };
}

export async function recoverPortfolio(projects: Size) {
  if (projects !== 1 && projects !== 3 && projects !== 10) throw Error("Invalid portfolio size");
  const root = mkdtempSync(join(tmpdir(), "neo-portfolio-recovery-"));
  function run(stage: "intake" | "recover") {
    return Bun.spawn([process.execPath, "--no-env-file", import.meta.path, stage, String(projects)], {
      cwd: root, env: { PATH: process.env.PATH, HOME: join(root, "home"), TMPDIR: join(root, "tmp"),
        TZ: "UTC", LANG: "C.UTF-8", GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "", NEO_LIVE: "0", NEO_SDK_LIVE: "0" },
      stdout: "ignore", stderr: "pipe", timeout: deadlineMs * 2, killSignal: "SIGKILL",
    });
  }
  try {
    for (const folder of ["repos", "home", "tmp", "restored"]) mkdirSync(join(root, folder), { mode: 0o700 });
    const repos = fixture(projects).names.map(name => join(root, "repos", name));
    const heads = repos.map(folder => {
      mkdirSync(folder);
      return initFixtureRepo(folder, basename(folder));
    });
    const source = run("intake");
    const error = new Response(source.stderr).text();
    try {
      await observe("intake checkpoint", () => existsSync(join(root, "ready")) || source.exitCode !== null, deadlineMs * 1.5);
      if (!existsSync(join(root, "ready"))) throw Error(await error);
    } finally {
      source.kill("SIGKILL");
      await source.exited;
    }
    deepStrictEqual(source.signalCode, "SIGKILL", "The intake process was interrupted");
    const key = join(root, "archive.key"), archive = join(root, "snapshot.neo"), restored = join(root, "restored", "ledger.db");
    await vault(["keygen", key]);
    const sealed = await vault(["seal", scope, key, join(root, "intake.db"), archive]);
    ok(sealed.archiveSha256);
    const verified = await vault(["verify", scope, key, archive, sealed.archiveSha256]);
    const receipt = await vault(["restore", scope, key, archive, restored, sealed.archiveSha256]);
    const archiveMatched = verified.verified && !verified.published && receipt.verified && receipt.published &&
      verified.archiveSha256 === sealed.archiveSha256 && receipt.archiveSha256 === sealed.archiveSha256;
    ok(archiveMatched, "Verified archive identity matches the restore receipt");
    const reboot = run("recover");
    const [stderr, code] = await Promise.all([new Response(reboot.stderr).text(), reboot.exited]);
    if (code !== 0) throw Error(stderr);
    deepStrictEqual(repos.map(cleanHead), heads, "Recovery preserves each isolated Git checkout");
    const { timings, ...report } = await Bun.file(join(root, "recovery.json")).json() as Awaited<ReturnType<typeof recover>>;
    return { projects, archiveMatched, ...report, timings: { restoreMs: receipt.ms, ...timings } };
  } finally { rmSync(root, { force: true, recursive: true }); }
}

if (import.meta.main) {
  const [stage, size] = process.argv.slice(2);
  const projects = Number(size);
  if (!stage) {
    for (const n of [1, 3, 10] as const) console.log(JSON.stringify(await recoverPortfolio(n)));
  } else {
    const root = process.cwd();
    ok(projects === 1 || projects === 3 || projects === 10, "Invalid portfolio size");
    ok(basename(root).startsWith("neo-portfolio-recovery-") && process.env.HOME === join(root, "home") &&
      process.env.TMPDIR === join(root, "tmp"), "Expected disposable portfolio fixture");
    if (stage === "intake") await intake(root, projects);
    else if (stage === "recover") writeFileSync(join(root, "recovery.json"), JSON.stringify(await recover(root, projects)));
    else throw Error("Invalid fixture stage");
  }
}
