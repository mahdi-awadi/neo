// ADR-0121: the kind router at dispatch. The harness (fake hub, driven start) is the one of dispatch-verify.test.ts.
import { test, expect } from "bun:test";
import { pinnedModel } from "../src/engine/worker-profile";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { CUSTOMER_CHAT, dispatchToProject, type DispatchDeps, type TodoEnd } from "../src/engine/dispatch";
import { createRegistry } from "../src/engine/registry";
import { openLedger } from "../src/engine/ledger";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { createTrace } from "../src/engine/trace";
import { DEFAULT_DECISION_SETTLE } from "../src/engine/decision-settle";
import type { Order } from "../src/types";
import type { RunDeps, RunHandlers, RunResult } from "../src/engine/session-runner";
import { workerSelection } from "../src/engine/context-policy";
import { DEFAULT_VERIFY_CFG, type VerifyMode } from "../src/engine/verify-cfg";
import type { HubVerifyInput, VerifyHub } from "../src/engine/verify-hub";
import type { Claim, Verification } from "../src/engine/verdict";
import { DEFAULT_COMMIT_FINISH_CFG } from "../src/engine/commit-finish";
import { DEFAULT_LANES_CFG } from "../src/engine/lanes";
import { REPORT_FINISH, VERBATIM_START, VERIFICATION_START } from "../src/engine/brief-sections";

const sh = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};

function project(): { root: string; dir: string; head: string } {
  const root = mkdtempSync(join(tmpdir(), "neo-dv-"));
  const dir = join(root, "proj");
  mkdirSync(dir);
  sh(dir, "init", "-q", "-b", "main");
  sh(dir, "config", "user.email", "t@t");
  sh(dir, "config", "user.name", "t");
  writeFileSync(join(dir, "a.ts"), "a\n");
  sh(dir, "add", ".");
  sh(dir, "commit", "-qm", "init");
  return { root, dir, head: sh(dir, "rev-parse", "HEAD") };
}

const claim = (status: Claim["status"] = "ready"): Claim => ({ status, summary: "did it", ran: [], changed: [], ref: null, risks: [], assumptions: [] });
const FROZEN = {
  kind: "frozen", hash: "h1",
  policy: { setup: [], checks: [{ name: "test" }], heldOut: false, programs: [], locales: [], paths: { tests: [], docs: [], ui: [], migration: [], contract: [] } },
} as never;

interface HubRig {
  hub: VerifyHub;
  calls: HubVerifyInput[];
  freezes: Array<[string, string, string]>;
  claims: Map<string, Claim>;
  results: Array<Verification | (() => Promise<Verification>)>;
}

function fakeHub(mode: VerifyMode, head: string, cfg: Partial<typeof DEFAULT_VERIFY_CFG> = {}): HubRig {
  const calls: HubVerifyInput[] = [];
  const freezes: Array<[string, string, string]> = [];
  const claims = new Map<string, Claim>();
  const results: HubRig["results"] = [];
  let n = 0;
  const ok: Verification = {
    orderId: "x", trigger: "settle", workKind: "feature", required: ["checks"], result: "pass", reason: "ok",
    evidence: [{ kind: "check", name: "test", source: "engine", ok: true }], findings: [], headSha: head, envId: "e", startedAt: 0, endedAt: 1,
  };
  const hub = {
    cfg: () => ({ ...DEFAULT_VERIFY_CFG, mode, ...cfg }),
    modeFor: () => mode,
    freeze: (f: string, sha: string, p: string) => (freezes.push([f, sha, p]), FROZEN),
    recordClaim: (id: string, _f: string, c: Claim) => void claims.set(id, c),
    latestClaim: (id: string) => claims.get(id),
    verify: async (i: HubVerifyInput) => {
      calls.push(i);
      const r = results[Math.min(n++, results.length - 1)];
      return r === undefined ? { ...ok, orderId: i.orderId, trigger: i.trigger } : typeof r === "function" ? r() : { ...r, orderId: i.orderId, trigger: i.trigger };
    },
    reverify: async () => ({ ok: false as const, text: "n/a" }),
    acceptancePrograms: () => undefined,
    heldOutRoots: () => [],
  } as unknown as VerifyHub;
  return { hub, calls, freezes, claims, results };
}

function makeDeps(over: Partial<DispatchDeps> = {}) {
  const replies: Array<{ text: string; priority?: string }> = [];
  const ledger = openLedger(":memory:");
  const registry = createRegistry();
  const d: DispatchDeps = {
    ledger, registry,
    meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"),
    reply: (_c, text, _p, priority) => void replies.push({ text, priority }),
    askApproval: async () => "deny",
    ...over,
  };
  return { d, replies };
}

function drivenStart() {
  const ctl: { h?: RunHandlers; runDeps?: Record<string, unknown>; order?: Order; closes: number; followUps: string[]; active: boolean; interrupts: number; resolve?: (r: RunResult) => void } =
    { closes: 0, followUps: [], active: false, interrupts: 0 };
  let didStart!: () => void;
  const started = new Promise<void>((resolve) => (didStart = resolve));
  const start = (o: Order, h: RunHandlers, runDeps: RunDeps = {}) => {
    ctl.h = h;
    ctl.order = o;
    ctl.runDeps = runDeps as Record<string, unknown>;
    didStart();
    let launchReported = false;
    return {
      followUp: (t: string) => void ctl.followUps.push(t),
      queued: () => 0,
      active: () => ctl.active,
      interrupt: async () => {
        ctl.interrupts++;
        ctl.resolve?.({ ...good, ok: false, summary: "interrupted" });
      },
      close: () => void ctl.closes++,
      closed: () => false,
      done: new Promise<RunResult>((res) => (ctl.resolve = (result) => {
        if (result.sessionId && !launchReported) {
          launchReported = true;
          const selection = workerSelection(runDeps);
          h.onEvent?.("worker_context_launch", { sdkSessionId: result.sessionId, ...selection,
            orderSize: selection.contextTokens === 1000000 ? "big" : "ordinary" });
        }
        res(result);
      })),
    };
  };
  return { ctl, start, started };
}
const wait = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const good: RunResult = { ok: true, sessionId: "s1", summary: "all done", costUsd: 0 };
const toolNames = (ctl: { runDeps?: Record<string, unknown> }): string[] => {
  const neo = (ctl.runDeps?.mcpServers as Record<string, { instance?: { _registeredTools?: Record<string, unknown> } }> | undefined)?.neo;
  return Object.keys(neo?.instance?._registeredTools ?? {});
};


/** A turn that ends, then settles (what the SDK stream does at a finish). */
const finishTurn = async (ctl: ReturnType<typeof drivenStart>["ctl"], r: RunResult = good) => {
  ctl.h!.onTurnComplete!(r);
  ctl.h!.onSettled!();
  await wait();
};

// ADR-0121 (plan P5 5.1): the kind router at dispatch: refused when off or for a customer, and with the switch on a
// research order runs on its own profile and is verified in enforce even where verification is off.
import { readKindsCfg } from "../src/engine/work-kinds";

const kindsOn = { ...readKindsCfg({}), enabled: true };

test("kinds off: a research order is refused, never run as code work", async () => {
  const { root, head } = project();
  const rig = fakeHub("off", head);
  const { d } = makeDeps({ verify: rig.hub });
  const a = drivenStart();
  const out = await dispatchToProject("proj", "research it", d, 1, { start: a.start as never, root, todoId: 7, workKind: "research" });
  expect(out).toContain("Not started");
  expect(out).toContain("kinds.enabled");
  expect(a.ctl.order).toBeUndefined();
});

test("kinds on but no verification hub: refused (it would end on the worker's word)", async () => {
  const { root } = project();
  const { d } = makeDeps({ kinds: kindsOn });
  const a = drivenStart();
  const out = await dispatchToProject("proj", "research it", d, 1, { start: a.start as never, root, workKind: "research" });
  expect(out).toContain("needs Neo's verification");
  expect(a.ctl.order).toBeUndefined();
});

test("customer work never gets a kind beyond code, even with the switch on", async () => {
  const { root, head } = project();
  const rig = fakeHub("off", head);
  const { d } = makeDeps({ verify: rig.hub, kinds: kindsOn });
  const a = drivenStart();
  const out = await dispatchToProject("proj", "research it", d, CUSTOMER_CHAT, { start: a.start as never, root, workKind: "research" });
  expect(out).toContain("customer");
  expect(a.ctl.order).toBeUndefined();
});

test("kinds on: a research order gets its profile, its brief line and enforce on a project whose verification is off", async () => {
  const { root, head } = project();
  const rig = fakeHub("off", head);
  const { d } = makeDeps({ verify: rig.hub, kinds: kindsOn });
  const s = drivenStart();
  await dispatchToProject("proj", "research the market", d, 1, { start: s.start as never, root, todoId: 7, workKind: "research" });
  await wait();
  expect(s.ctl.order).toBeDefined();
  expect(d.ledger.orderFacts(s.ctl.order!.id)).toMatchObject({ workKind: "research", verifyMode: "enforce" });
  expect(s.ctl.order!.task).toContain("Neo fetches every link");
  expect(s.ctl.runDeps!.webFetch).toBe(true);
  expect(String(s.ctl.runDeps!.model)).toContain("opus");
  const agents = s.ctl.runDeps!.agents as Record<string, { tools?: string[] }> | undefined;
  expect(agents?.searcher?.tools).toContain("WebFetch");
  s.ctl.resolve!(good);
  await wait();
});

test("kinds on: a code order is unchanged (no web rule, the project's own mode)", async () => {
  const { root, head } = project();
  const rig = fakeHub("off", head);
  const { d } = makeDeps({ verify: rig.hub, kinds: kindsOn });
  const s = drivenStart();
  await dispatchToProject("proj", "build it", d, 1, { start: s.start as never, root, todoId: 7, workKind: "feature" });
  await wait();
  expect(s.ctl.runDeps!.webFetch).toBeUndefined();
  expect(rig.freezes).toHaveLength(0);
  s.ctl.resolve!(good);
  await wait();
});

test("kinds on, verification off for the project: a failing kind check still ends the order failed (enforce, D7 a)", async () => {
  const { root, head } = project();
  const rig = fakeHub("off", head);
  rig.results.push({
    orderId: "x", trigger: "settle", workKind: "research", required: ["research"], result: "fail", reason: "1 links do not open",
    evidence: [{ kind: "research", name: "links", source: "engine", ok: false, note: "1 links do not open" }],
    findings: [], headSha: head, envId: "e", startedAt: 0, endedAt: 1,
  } as Verification);
  const ends: TodoEnd[] = [];
  const { d } = makeDeps({ verify: rig.hub, kinds: kindsOn, models: { default: "claude-opus-4-1", aliases: { haiku: "claude-haiku-pinned" } } as never });
  const { ctl, start } = drivenStart();
  await dispatchToProject("proj", "research it", d, 1, { start: start as never, root, todoId: 7, workKind: "research", hooks: { onEnd: (e) => void ends.push(e) } });
  await wait();
  const agents = ctl.runDeps!.agents as Record<string, { model?: string }>;
  expect(agents.searcher!.model).toBe(pinnedModel({ default: "x", aliases: { haiku: "claude-haiku-pinned" } } as never, "haiku")!);
  rig.claims.set(ctl.order!.id, claim("ready"));
  for (let k = 0; k < 4; k++) await finishTurn(ctl);
  ctl.resolve!(good);
  await wait();
  expect(rig.calls.length).toBeGreaterThan(0);
  expect(rig.calls[0]!.workKind).toBe("research");
  expect(ends[0]!.verdict).toMatchObject({ verdict: "failed" });
});

test("ledger: a stored research todo reads back as research, never as feature", () => {
  const { d } = makeDeps();
  const t = d.ledger.addTodo({ project: "proj", folder: "/tmp/proj", brief: "b", workClass: "interactive", createdBy: "company", workKind: "research" } as never, 1000);
  expect(d.ledger.todoById(t.id)!.workKind).toBe("research");
});
