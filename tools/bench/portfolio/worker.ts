import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMeter } from "../../../src/engine/budget";
import { openLedger } from "../../../src/engine/ledger";
import { createRegistry } from "../../../src/engine/registry";
import { createTodoQueue } from "../../../src/engine/todo-queue";
import { openTrustStore } from "../../../src/engine/trust";
import { fixture, fixtureMode, type Event } from "./trace";

// A fixed, clean repository with no hooks, remotes or network protocols. Keep setup outside t0.
function git(folder: string, ...args: string[]) {
  const date = "2000-01-01T00:00:00Z";
  const r = Bun.spawnSync(["git", "-c", "user.name=Fixture", "-c", "user.email=test@neo.invalid", ...args], {
    cwd: folder, env: { PATH: process.env.PATH, HOME: folder, GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "",
      GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }, stdout: "pipe", stderr: "pipe", timeout: 5000,
  });
  if (!r.success) throw Error("Local fixture Git command failed: " + args[0]);
  return r.stdout.toString().trim();
}

function cleanHead(folder: string) {
  if (git(folder, "status", "--porcelain") || git(folder, "remote")) throw Error("unexpected fixture change");
  return git(folder, "rev-parse", "--verify", "HEAD^{commit}");
}

type Probe = { onDisk: boolean; script(id: number, project: string, rank: number): string };

/** Exercise the real queue, ledger, registry and dispatch. Only worker completion is scripted. */
export async function exercise(input: ReturnType<typeof fixture>, mode = fixtureMode(), probe?: Probe) {
  if (input.some(r => !/^P\d{2}$/.test(r.project))) throw Error("invalid fixture project");
  const root = mkdtempSync(join(tmpdir(), "portfolio-"));
  try {
    const ledger = openLedger(probe?.onDisk ? join(root, "fixture.db") : ":memory:"), registry = createRegistry();
    const events = new Map<number, Event & { result?: string }>(), pending: Array<{ rank: number; finish(): void }> = [];
    const held = "fixture-decision";
    const folders = new Set(input.map(j => join(root, j.project)));
    const heads = new Map<string, string>();
    for (const folder of folders) {
      mkdirSync(folder);
      if (mode === "git") {
        git(folder, "init", "--template=", "-b", "main");
        writeFileSync(join(folder, "README.md"), "# Queue fixture\n");
        git(folder, "add", "README.md");
        git(folder, "commit", "-m", "Queue fixture");
        heads.set(folder, cleanHead(folder));
      }
      ledger.setTodoPaused(folder, "fixture-preload");
    }
    let completed = 0, peakWorkers = 0;
    let onStart: (() => void) | undefined;
    let t0 = 0;
    const elapsed = () => performance.now() - t0;
    const queue = createTodoQueue({
      ledger, registry, onFailure: () => "continue", uncommitted: () => [],
      dispatchOpts: {
        start(order, handlers, deps) {
          const at = elapsed();
          const { id } = ledger.todoByOrder(order.id)!;
          const row = events.get(id)!;
          row.starts.push(at);
          const { promise, resolve } = Promise.withResolvers<string>();
          const sessionId = "fake-" + id;
          pending.push({ rank: input[id - 1]!.rank, finish() {
            handlers.onEvent?.("worker_context_launch", {
              sdkSessionId: sessionId, provider: deps?.provider ?? "subscription", model: deps?.model,
              effort: deps?.effort, orderSize: deps?.orderSize, contextTokens: deps?.contextTokens,
            });
            resolve(probe?.script(id, row.project, input[id - 1]!.rank) ?? "fixture completed");
          } });
          peakWorkers = Math.max(peakWorkers, pending.length);
          onStart?.();
          return {
            done: promise.then(summary => ({ ok: true, sessionId, summary, costUsd: 0 })),
            followUp() {}, interrupt: async () => {}, close() {}, active: () => true, closed: () => false, queued: () => 0,
          };
        },
      },
      onDone(todo) {
        const row = events.get(todo.id)!;
        row.done = elapsed();
        if (probe && todo.status === "done" && todo.project === row.project) row.result = todo.result;
        completed++;
      },
    });
    const deps = {
      workRoot: root, ledger, registry, trust: openTrustStore(":memory:"),
      dispatchProgressMs: 0, dispatchStallMs: 0,
      meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
      reply: () => {}, askApproval: async () => "deny" as const,
    };
    queue.setLauncher(() => ({ deps, replyChat: 1 }));
    // Admit through the queue so sizing and provenance use the normal production paths.
    for (const job of input) {
      await queue.submit({ project: job.project, brief: "Inspect the fixture", workClass: "interactive", size: "standard" }, deps, 1);
      const id = events.size + 1;
      const todo = ledger.todoById(id);
      if (todo?.status !== "queued" || todo.project !== job.project) throw Error("fixture not queued");
      events.set(id, { id, project: job.project, starts: [], released: 0 });
      if (job.approval) ledger.updateTodo(id, { status: "waiting", waitingOn: held });
    }
    const admitted = ledger.listEvents({ kind: "todo_size_set", limit: input.length }).length;
    const approval = [...events.values()][input.findIndex(job => job.approval)]!;
    for (const folder of folders) ledger.setTodoPaused(folder, null);
    const cpu = process.cpuUsage();
    t0 = performance.now();
    await queue.pump();
    // Complete the current wave, drain the actual dispatch continuations, then start the next
    // wave. No simulated service time or artificial wall-clock sleeps enter the measurements.
    for (let wave = 0; wave <= input.length && completed < input.length; wave++) {
      if (!approval.released && completed >= input.length / 2) {
        approval.released = elapsed();
        queue.decisionAnswered(held, "Proceed?", "Yes");
      }
      if (!pending.length) await queue.pump();
      // A completion can already own the next launch while its Git read
      // is in flight. One turn of the event loop does not drain that I/O.
      // Keep the same wave for both arms: one worker per eligible project.
      const eligible = new Set([...events.values()]
        .filter(row => row.done === undefined && (row !== approval || row.released > 0))
        .map(row => row.project)).size;
      if (pending.length < eligible) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            onStart = undefined;
            reject(Error(`only ${pending.length} of ${eligible} eligible workers started`));
          }, 120_000);
          onStart = () => {
            if (pending.length < eligible) return;
            clearTimeout(timer);
            onStart = undefined;
            resolve();
          };
        });
      }
      if (!pending.length) break;
      for (const job of pending.splice(0).sort((a, b) => a.rank - b.rank)) job.finish();
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    const elapsedMs = elapsed(), usage = process.cpuUsage(cpu);
    const cpuMs = (usage.user + usage.system) / 1000;
    const peakRssKiB = process.resourceUsage().maxRSS;
    // A successful callback alone cannot stand in for the final durable status.
    for (const row of events.values()) {
      if (ledger.todoById(row.id)?.status !== "done") delete row.done;
    }
    for (const [folder, head] of heads) if (cleanHead(folder) !== head) throw Error("fixture HEAD changed");
    return { mode, admitted, cleanLocalRepos: heads.size, events: [...events.values()], peakWorkers, elapsedMs, cpuMs, peakRssKiB };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const projects = Number(process.argv[2]), seed = Number(process.argv[3]);
  const input = fixture(projects, seed), mode = fixtureMode(process.argv[4]);
  await exercise(fixture(projects, 0, 24), mode); // warm the runtime, then start a fresh ledger
  console.log(JSON.stringify({ projects, seed, input, ...await exercise(input, mode) }));
}
