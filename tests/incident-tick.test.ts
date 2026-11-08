import { test, expect, describe, afterAll } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openLedger, type Ledger, type SourceIssueRow } from "../src/engine/ledger";
import { createIncidentTick, fixContained, incidentSourceMetaKey } from "../src/engine/incident-tick";
import { DEFAULT_INCIDENTS_CFG, type IncidentSourceCfg } from "../src/engine/diagnose-cfg";
import type { NeoConfig } from "../src/config";
import type { RunCommandResult } from "../src/engine/run-command";
import type { CauseInput } from "../src/engine/cause";
import { git } from "../src/engine/git-read";

const root = mkdtempSync(join(tmpdir(), "incident-tick-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const DAY = 86_400_000;
const H = 3_600_000;
const T0 = Date.UTC(2026, 10, 6, 10, 0, 0);

const g = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();
function repo(name: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  g(dir, "init", "-q", "-b", "main");
  return dir;
}
function commit(dir: string, file: string, content: string, msg: string): string {
  mkdirSync(join(dir, file, ".."), { recursive: true });
  writeFileSync(join(dir, file), content);
  g(dir, "add", "-A");
  g(dir, "commit", "-q", "-m", msg);
  return g(dir, "rev-parse", "HEAD");
}

describe("fixContained", () => {
  test("ancestor: true; a descendant deploy holds the fix", () => {
    const d = repo("anc");
    const a = commit(d, "src/a.ts", "1", "a");
    const b = commit(d, "src/b.ts", "2", "b");
    expect(fixContained(d, a, b, undefined, git)).toBe(true);
    expect(fixContained(d, b, a, undefined, git)).toBe(false);
  });
  test("squash merge: the fix sha is not an ancestor but the test blob matches", () => {
    const d = repo("squash");
    commit(d, "README", "x", "base");
    g(d, "checkout", "-q", "-b", "fix");
    commit(d, "src/a.ts", "fix", "fix part");
    const fix = commit(d, "tests/a.test.ts", "test body", "test");
    g(d, "checkout", "-q", "main");
    g(d, "merge", "--squash", "fix");
    g(d, "commit", "-q", "-m", "squashed");
    const deployed = g(d, "rev-parse", "HEAD");
    expect(fixContained(d, fix, deployed, undefined, git)).toBe(false);
    expect(fixContained(d, fix, deployed, "tests/a.test.ts", git)).toBe(true);
    expect(fixContained(d, fix, deployed, "tests/other.test.ts", git)).toBe(false);
  });
  test("a commit on another branch only: false", () => {
    const d = repo("other");
    commit(d, "README", "x", "base");
    const deployed = g(d, "rev-parse", "HEAD");
    g(d, "checkout", "-q", "-b", "side");
    const fix = commit(d, "tests/a.test.ts", "t", "side");
    expect(fixContained(d, fix, deployed, "tests/a.test.ts", git)).toBe(false);
  });
  test("a sha that looks like an option is refused", () => {
    const d = repo("opt");
    commit(d, "README", "x", "base");
    expect(fixContained(d, "--all", "HEAD", undefined, git)).toBe(false);
  });
});

// ---- the tick ----
const mem = (): Ledger => openLedger(":memory:");
const cfgOf = (over: Record<string, unknown> = {}, obs: "never" | "redacted" = "never"): NeoConfig =>
  ({ incidents: { ...DEFAULT_INCIDENTS_CFG, enabled: true, ...over }, observability: { prodTelemetry: obs } }) as unknown as NeoConfig;
const cmdSource = (over: Partial<IncidentSourceCfg> = {}): IncidentSourceCfg =>
  ({ project: "p", kind: "command", env: "dev", command: ["errs"], timeoutMs: 1000, maxItems: 50, ...over });
const ok = (stdout: string): RunCommandResult => ({ exit: 0, stdout, stderr: "", timedOut: false, truncated: false, durationMs: 1 });
const line = (o: Record<string, unknown> = {}) =>
  JSON.stringify({ fingerprint: "f1", title: "Boom", count: 3, firstSeen: T0 - H, lastSeen: T0 - 60_000, ...o });

const workRoot = join(root, "work");
mkdirSync(join(workRoot, "p"), { recursive: true });
mkdirSync(join(root, "neo"), { recursive: true });

function make(opts: { env?: Record<string, string>; fetch?: never; led?: Ledger; cfg?: NeoConfig; run?: (cmd: string[]) => Promise<RunCommandResult>; now: { t: number }; notes?: { send: (...a: any[]) => any } }) {
  const led = opts.led ?? mem();
  const run = opts.run ?? (async () => ok(""));
  const tick = createIncidentTick({
    ledger: led, cfg: () => opts.cfg ?? cfgOf(), run: run as never, neoFolder: join(root, "neo"), workRoot,
    now: () => opts.now.t, git, ...(opts.env ? { env: opts.env } : {}), ...(opts.fetch ? { fetch: opts.fetch } : {}), ...(opts.notes ? { notes: opts.notes as never } : {}),
  });
  return { led, tick };
}

describe("ingest", () => {
  test("off: nothing runs and nothing is stored", async () => {
    const now = { t: T0 };
    let ran = 0;
    const { led, tick } = make({ now, cfg: cfgOf({ enabled: false, sources: [cmdSource()] }), run: async () => (ran++, ok(line())) });
    await tick();
    expect(ran).toBe(0);
    expect(led.listIncidents({ limit: 10 })).toEqual([]);
  });

  test("a command source creates a row once and refreshes it on the next read (2.8.1)", async () => {
    const now = { t: T0 };
    let out = line();
    const { led, tick } = make({ now, cfg: cfgOf({ sources: [cmdSource()] }), run: async () => ok(out) });
    await tick();
    const r1 = led.listIncidents({ limit: 10 });
    expect(r1).toHaveLength(1);
    expect(r1[0]).toMatchObject({ project: "p", folder: join(workRoot, "p"), state: "open", events: 3, source: "command", env: "dev" });
    expect(led.listEvents({ kind: "incident_opened" })).toHaveLength(1);
    expect(led.getMeta(incidentSourceMetaKey("p", cmdSource()))?.value).toMatchObject({ lastReadAt: T0, lastOkAt: T0, invalid: 0 });
    now.t += DAY;
    out = line({ count: 9, lastSeen: now.t - 1000 });
    await tick();
    const r2 = led.listIncidents({ limit: 10 });
    expect(r2).toHaveLength(1);
    expect(r2[0]!.events).toBe(9);
    expect(led.listEvents({ kind: "incident_opened" })).toHaveLength(1);
  });

  test("readEveryMs is respected; derive still runs every call (2.8.9)", async () => {
    const now = { t: T0 };
    let ran = 0;
    const { tick } = make({ now, cfg: cfgOf({ sources: [cmdSource()] }), run: async () => (ran++, ok(line())) });
    await tick();
    now.t += 1000;
    await tick();
    expect(ran).toBe(1);
    now.t += DEFAULT_INCIDENTS_CFG.readEveryMs;
    await tick();
    expect(ran).toBe(2);
  });

  test("two overlapping calls run once (2.8.9)", async () => {
    const now = { t: T0 };
    let ran = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { tick } = make({ now, cfg: cfgOf({ sources: [cmdSource()] }), run: async () => (ran++, await gate, ok(line())) });
    const a = tick();
    const b = tick();
    release();
    await Promise.all([a, b]);
    expect(ran).toBe(1);
  });

  test("a prod source is refused: never read, one event per local day (2.6.1)", async () => {
    const now = { t: T0 };
    let ran = 0;
    const { led, tick } = make({ now, cfg: cfgOf({ sources: [cmdSource({ env: "prod" })] }), run: async () => (ran++, ok(line())) });
    await tick();
    now.t += DEFAULT_INCIDENTS_CFG.readEveryMs;
    await tick();
    expect(ran).toBe(0);
    expect(led.listEvents({ kind: "incident_source_refused" })).toHaveLength(1);
    now.t += DAY;
    await tick();
    expect(led.listEvents({ kind: "incident_source_refused" })).toHaveLength(2);
    expect(led.listIncidents({ limit: 10 })).toEqual([]);
  });

  test("a prod source is not read even with prodTelemetry redacted (no redaction built yet)", async () => {
    const now = { t: T0 };
    let ran = 0;
    const { led, tick } = make({ now, cfg: cfgOf({ sources: [cmdSource({ env: "prod" })] }, "redacted"), run: async () => (ran++, ok(line())) });
    await tick();
    expect(ran).toBe(0);
    expect(led.listIncidents({ limit: 10 })).toEqual([]);
    expect(led.listEvents({ kind: "incident_source_refused" })).toHaveLength(1);
  });

  test("a truncated read creates incidents but does not set lastOkAt", async () => {
    const now = { t: T0 };
    const { led, tick } = make({ now, cfg: cfgOf({ sources: [cmdSource()] }), run: async () => ({ ...ok(line()), truncated: true }) });
    await tick();
    expect(led.listIncidents({ limit: 10 })).toHaveLength(1);
    const meta = led.getMeta(incidentSourceMetaKey("p", cmdSource()))!.value as Record<string, unknown>;
    expect(meta.lastReadAt).toBe(T0);
    expect(meta.lastOkAt).toBeUndefined();
  });

  test("a failing source records one error a day and keeps lastOkAt", async () => {
    const now = { t: T0 };
    let fail = false;
    const { led, tick } = make({
      now, cfg: cfgOf({ sources: [cmdSource()] }),
      run: async () => (fail ? { ...ok(""), exit: 1 } : ok(line())),
    });
    await tick();
    fail = true;
    now.t += DEFAULT_INCIDENTS_CFG.readEveryMs;
    await tick();
    now.t += DEFAULT_INCIDENTS_CFG.readEveryMs;
    await tick();
    expect(led.listEvents({ kind: "incident_source_error" })).toHaveLength(1);
    const meta = led.getMeta(incidentSourceMetaKey("p", cmdSource()))!.value as Record<string, unknown>;
    expect(meta.lastOkAt).toBe(T0);
    expect(typeof meta.error).toBe("string");
  });

  test("a command source whose project folder is missing is a source error", async () => {
    const now = { t: T0 };
    let ran = 0;
    const { led, tick } = make({ now, cfg: cfgOf({ sources: [cmdSource({ project: "nope" })] }), run: async () => (ran++, ok(line())) });
    await tick();
    expect(ran).toBe(0);
    expect(led.listEvents({ kind: "incident_source_error" })).toHaveLength(1);
  });

  test("engine faults: project is the neo folder's name; since falls back to lookbackDays", async () => {
    const now = { t: T0 };
    const led = mem();
    led.recordEvent("engine_fault", { at: T0 - DAY, data: { component: "dispatch", message: "boom 12" } });
    led.recordEvent("engine_fault", { at: T0 - 2 * DAY, data: { component: "dispatch", message: "boom 99" } });
    led.recordEvent("engine_fault", { at: T0 - 30 * DAY, data: { component: "old", message: "ancient" } });
    const { tick } = make({ led, now, cfg: cfgOf({ sources: [{ project: "neo", kind: "engine-faults", env: "dev", timeoutMs: 1, maxItems: 10 }] }) });
    await tick();
    const rows = led.listIncidents({ limit: 10 });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ project: "neo", folder: join(root, "neo"), events: 2, source: "engine-faults" });
  });

  test("a new row carries whatChangedFrom/To from the deploys around its first sighting", async () => {
    const now = { t: T0 };
    const led = mem();
    led.recordDeploySeen("p", join(workRoot, "p"), undefined, "sha1", T0 - 5 * H);
    led.recordDeploySeen("p", join(workRoot, "p"), "sha1", "sha2", T0 - 2 * H);
    led.recordDeploySeen("p", join(workRoot, "p"), "sha2", "sha3", T0 - 10 * 60_000);
    const { tick } = make({ led, now, cfg: cfgOf({ sources: [cmdSource()] }), run: async () => ok(line({ firstSeen: T0 - H })) });
    await tick();
    expect(led.listIncidents({ limit: 1 })[0]).toMatchObject({ whatChangedFrom: "sha1", whatChangedTo: "sha2" });
  });
});

// ---- derive ----
const suspected = (project?: string): CauseInput => ({
  status: "suspected", file: "src/a.ts", line: 4, condition: "cond", firstWrongState: "s", whyUpstream: "because upstream",
  observations: [], distinguishingExperiment: "e", rejected: [], ...(project ? { project } : {}),
}) as CauseInput;

function seedRow(led: Ledger, folder: string, over: Partial<SourceIssueRow> = {}) {
  return led.upsertIncidentFromSource(
    { fingerprint: "f1", title: "Boom", count: 3, firstSeen: T0 - DAY, lastSeen: T0 - 12 * H, project: "p", folder, source: "command", env: "dev", ...over },
    T0 - DAY,
  ).row;
}
function readyFix(led: Ledger, incId: number, headSha: string, at: number, withVerification = true) {
  const t = led.addTodo({ project: "p", folder: "/f", brief: "b", workClass: "interactive", createdBy: "operator", incidentId: incId });
  led.recordOrder({ id: `o${at}`, source: "neo", folder: "/f", task: "t", chatId: -2, createdAt: at });
  led.setOrderStart(`o${at}`, { todoId: t.id });
  led.recordOutcome(`o${at}`, "done", "s", at);
  let vid: number | undefined;
  if (withVerification) {
    vid = led.recordVerification({
      orderId: `o${at}`, folder: "/f", project: "p", trigger: "settle", workKind: "bug", required: [], headSha, envId: "e",
      result: "pass", reason: "ok", findings: [], startedAt: 1, endedAt: 2,
      evidence: [
        { kind: "reproduction", name: "reproduced", source: "engine", ok: true, ref: "tests/a.test.ts" },
        { kind: "cause", name: "cause", source: "engine", ok: true, ref: "cause:7" },
      ],
    });
  }
  led.setOrderEnd(`o${at}`, { verdict: "ready", headSha, ...(vid ? { verificationId: vid } : {}) });
  return t;
}
const setDeploy = (led: Ledger, project: string, sha: string, at: number) => led.setMeta(`deploy:${project}`, { at, sha, branch: "main", undeployed: 0 }, at);
const setSourceOk = (led: Ledger, at: number) => led.setMeta(incidentSourceMetaKey("p", cmdSource()), { lastReadAt: at, lastOkAt: at, invalid: 0 }, at);

describe("derive from facts", () => {
  test("open -> fix_verified from a ready order of a linked todo; a failed verdict changes nothing (2.8.2)", async () => {
    const now = { t: T0 };
    const led = mem();
    const row = seedRow(led, join(workRoot, "p"));
    const t = led.addTodo({ project: "p", folder: "/f", brief: "b", workClass: "interactive", createdBy: "operator", incidentId: row.id });
    led.recordOrder({ id: "bad", source: "neo", folder: "/f", task: "t", chatId: -2, createdAt: 5 });
    led.setOrderStart("bad", { todoId: t.id });
    led.recordOutcome("bad", "done", "s", 5);
    led.setOrderEnd("bad", { verdict: "failed", headSha: "h0" });
    const { tick } = make({ led, now });
    await tick();
    expect(led.incidentById(row.id)!.state).toBe("open");
    readyFix(led, row.id, "h1", 100);
    await tick();
    expect(led.incidentById(row.id)).toMatchObject({ state: "fix_verified", fixSha: "h1", fixOrderId: "o100", testPath: "tests/a.test.ts", causeId: 7, fixVerifiedAt: 100 });
    expect(led.listEvents({ kind: "incident_state" })[0]!.data).toMatchObject({ id: row.id, from: "open", to: "fix_verified" });
  });

  test("fix_verified -> deployed -> observed -> resolved from real facts (2.8.3-2.8.5)", async () => {
    const now = { t: T0 };
    const led = mem();
    const d = repo("flow");
    const base = commit(d, "README", "x", "base");
    const row = seedRow(led, d);
    const fixSha = commit(d, "tests/a.test.ts", "t", "fix");
    const fixTodo = readyFix(led, row.id, fixSha, 100);
    led.updateTodo(fixTodo.id, { status: "done" });
    const { tick } = make({ led, now, cfg: cfgOf({ sources: [cmdSource()], readEveryMs: 1e15 }) });
    await tick(); // fix_verified
    expect(led.incidentById(row.id)!.state).toBe("fix_verified");
    setDeploy(led, "p", base, T0); // deployed code does not hold the fix
    await tick();
    expect(led.incidentById(row.id)!.state).toBe("fix_verified");
    setDeploy(led, "p", fixSha, T0);
    await tick();
    const dep = led.incidentById(row.id)!;
    expect(dep).toMatchObject({ state: "deployed", deployedSha: fixSha, deployedBy: "engine", deployedAt: T0 });
    expect(dep.observedUntil).toBe(T0 + DEFAULT_INCIDENTS_CFG.observeDays * DAY);
    // before the window ends: stays deployed
    now.t = T0 + 2 * DAY;
    setSourceOk(led, now.t);
    await tick();
    expect(led.incidentById(row.id)!.state).toBe("deployed");
    // window over but the source has not been read OK after it: stays deployed
    now.t = dep.observedUntil! + H;
    led.setMeta(incidentSourceMetaKey("p", cmdSource()), { lastReadAt: now.t, lastOkAt: dep.observedUntil! - H, error: "x", invalid: 0 }, now.t);
    await tick();
    expect(led.incidentById(row.id)!.state).toBe("deployed");
    // read OK after the window: observed, then resolved (test path set, no open todo)
    setSourceOk(led, now.t);
    await tick();
    expect(led.incidentById(row.id)!.state).toBe("observed");
    await tick();
    expect(led.incidentById(row.id)).toMatchObject({ state: "resolved", resolvedBy: "engine" });
  });

  test("observed stays observed while a linked todo is open, a waiting one counts (2.8.5)", async () => {
    const now = { t: T0 };
    const led = mem();
    const row = seedRow(led, join(workRoot, "p"));
    led.updateIncident(row.id, { state: "observed", testPath: "tests/a.test.ts", deployedAt: T0 - 10 * DAY, lastSeen: T0 - 20 * DAY }, T0 - 1);
    const t = led.addTodo({ project: "p", folder: "/f", brief: "b", workClass: "interactive", createdBy: "operator", incidentId: row.id });
    led.updateTodo(t.id, { status: "waiting" });
    const { tick } = make({ led, now });
    await tick();
    expect(led.incidentById(row.id)!.state).toBe("observed");
    led.updateTodo(t.id, { status: "done" });
    await tick();
    expect(led.incidentById(row.id)!.state).toBe("resolved");
  });

  test("a sighting after the deploy reopens it once and raises one item (2.8.6)", async () => {
    const now = { t: T0 };
    const led = mem();
    const row = seedRow(led, join(workRoot, "p"), { lastSeen: T0 - DAY });
    led.updateIncident(row.id, { state: "deployed", fixSha: "abc", deployedAt: T0 - 3 * H, deployedSha: "abc", deployedBy: "engine", observedUntil: T0 + DAY, lastSeen: T0 - H }, T0 - 1);
    const { tick } = make({ led, now });
    await tick();
    await tick();
    const r = led.incidentById(row.id)!;
    expect(r).toMatchObject({ state: "open", reopenedCount: 1, sweepAttempts: 0 });
    expect(r.fixSha).toBeUndefined();
    expect(r.deployedAt).toBeUndefined();
    expect(led.listEvents({ kind: "incident_reopened" })).toHaveLength(1);
    const items = led.listOpenAttention({ now: T0 }).filter((i) => i.kind === "incident_reopened");
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ severity: "high", project: "p", source: "incident" });
  });

  test("a reopened incident does not take the old ready order again (edge 17)", async () => {
    const now = { t: T0 };
    const led = mem();
    const row = seedRow(led, join(workRoot, "p"), { lastSeen: T0 - DAY });
    readyFix(led, row.id, "abc", 100);
    led.updateIncident(row.id, { state: "deployed", fixSha: "abc", fixVerifiedAt: 100, deployedAt: T0 - 3 * H, deployedSha: "abc", deployedBy: "engine", observedUntil: T0 + DAY, lastSeen: T0 - H }, T0 - 1);
    const { tick } = make({ led, now });
    await tick();
    await tick();
    await tick();
    expect(led.incidentById(row.id)).toMatchObject({ state: "open", reopenedCount: 1 });
    expect(led.incidentById(row.id)!.fixSha).toBeUndefined();
    // a NEWER ready order after the reopen is taken
    now.t += H;
    readyFix(led, row.id, "def", now.t + 5);
    await tick();
    expect(led.incidentById(row.id)).toMatchObject({ state: "fix_verified", fixSha: "def" });
  });

  test("two sources of one project and kind keep separate read state (edge 14)", async () => {
    const now = { t: T0 };
    const led = mem();
    const row = seedRow(led, join(workRoot, "p"), { lastSeen: T0 - 20 * DAY });
    led.updateIncident(row.id, { state: "deployed", fixSha: "abc", deployedAt: T0 - 10 * DAY, deployedSha: "abc", deployedBy: "engine", observedUntil: T0 - DAY, lastSeen: T0 - 20 * DAY }, T0 - 1);
    const good = cmdSource({ command: ["good"] });
    const bad = cmdSource({ command: ["bad"] });
    const { tick } = make({
      led, now, cfg: cfgOf({ sources: [good, bad] }),
      run: async (cmd) => (cmd[0] === "good" ? ok("") : { ...ok(""), exit: 1 }),
    });
    await tick();
    expect(led.getMeta(incidentSourceMetaKey("p", good))?.value).toMatchObject({ lastOkAt: T0 });
    expect((led.getMeta(incidentSourceMetaKey("p", bad))?.value as Record<string, unknown>).lastOkAt).toBeUndefined();
    expect(led.incidentById(row.id)!.state).toBe("deployed"); // the failing source blocks "observed"
  });

  test("a resolved row reopens on a new sighting, but other rules do not touch it", async () => {
    const now = { t: T0 };
    const led = mem();
    const quiet = seedRow(led, join(workRoot, "p"), { fingerprint: "q" });
    led.updateIncident(quiet.id, { state: "resolved", resolvedAt: T0 - DAY, resolvedBy: "engine", lastSeen: T0 - 2 * DAY }, T0 - 1);
    const back = seedRow(led, join(workRoot, "p"), { fingerprint: "b" });
    led.updateIncident(back.id, { state: "resolved", resolvedAt: T0 - DAY, resolvedBy: "engine", lastSeen: T0 - H }, T0 - 1);
    const { tick } = make({ led, now });
    await tick();
    expect(led.incidentById(quiet.id)!.state).toBe("resolved");
    expect(led.incidentById(back.id)!.state).toBe("open");
  });
});

// ---- ticket ----
describe("cross-project ticket (2.9.6)", () => {
  function failedHandback(led: Ledger, incId: number, causeProject: string | undefined, verdict: "handback" | "blocked" | "failed" = "handback") {
    const t = led.addTodo({ project: "p", folder: "/f", brief: "b", workClass: "interactive", createdBy: "operator", incidentId: incId });
    led.recordOrder({ id: "oh", source: "neo", folder: "/f", task: "t", chatId: -2, createdAt: 50 });
    led.setOrderStart("oh", { todoId: t.id });
    led.recordOutcome("oh", "done", "s", 50);
    led.setOrderEnd("oh", { verdict });
    led.updateTodo(t.id, { status: "failed", orderId: "oh", endedAt: 60 });
    led.recordCause({
      orderId: "oh", todoId: t.id, project: "p", folder: "/f", kind: "suspected", file: "src/a.ts", line: 4,
      ...(causeProject ? { causeProject } : {}), body: suspected(causeProject),
    }, 55);
  }

  test("sends one note to the cause project, stores its id, and sends no second", async () => {
    const now = { t: T0 };
    const led = mem();
    const row = seedRow(led, join(workRoot, "p"));
    failedHandback(led, row.id, "other");
    const sent: any[] = [];
    const notes = { send: (...a: any[]) => (sent.push(a), { ok: true, text: "sent", id: 42 }) };
    const { tick } = make({ led, now, notes });
    await tick();
    await tick();
    expect(sent).toHaveLength(1);
    const [from, input] = sent[0];
    expect(from).toMatchObject({ project: "p", folder: join(workRoot, "p"), chatId: -4 });
    expect(input).toMatchObject({ to: "other", kind: "request", severity: "normal", ref: `incident-${row.id}` });
    expect(input.title).toBe(`Incident #${row.id} in p traces to your code`);
    expect(input.body).toContain("Boom");
    expect(input.body).toContain("src/a.ts");
    expect(led.incidentById(row.id)!.ticketNoteId).toBe("42");
    expect(led.listEvents({ kind: "incident_ticket" })).toHaveLength(1);
  });

  test("no ticket for the same project, a failed verdict, or no notes wired", async () => {
    const now = { t: T0 };
    const sent: any[] = [];
    const notes = { send: (...a: any[]) => (sent.push(a), { ok: true, text: "", id: 1 }) };
    for (const [cp, verdict] of [["p", "handback"], ["other", "failed"], [undefined, "handback"]] as const) {
      const led = mem();
      const row = seedRow(led, join(workRoot, "p"));
      failedHandback(led, row.id, cp, verdict);
      await make({ led, now, notes }).tick();
    }
    expect(sent).toHaveLength(0);
    const led = mem();
    const row = seedRow(led, join(workRoot, "p"));
    failedHandback(led, row.id, "other");
    await make({ led, now }).tick();
    expect(led.incidentById(row.id)!.ticketNoteId).toBeUndefined();
  });

  test("a refused note is recorded and not retried on later ticks", async () => {
    const now = { t: T0 };
    const led = mem();
    const row = seedRow(led, join(workRoot, "p"));
    failedHandback(led, row.id, "other");
    let n = 0;
    const notes = { send: () => (n++, { ok: false, text: "refused: looks like a secret" }) };
    const { tick } = make({ led, now, notes });
    await tick();
    await tick();
    expect(n).toBe(1);
    expect(led.incidentById(row.id)!.ticketNoteId).toBeUndefined();
    expect(led.listEvents({ kind: "incident_ticket" })[0]!.data).toMatchObject({ id: row.id, refused: "refused: looks like a secret" });
  });
});

test("never throws: a broken ledger read is contained", async () => {
  const now = { t: T0 };
  const led = mem();
  const broken = { ...led, listIncidents: () => { throw new Error("db gone"); } } as unknown as Ledger;
  const { tick } = make({ led: broken, now });
  await expect(tick()).resolves.toBeUndefined();
});

describe("the tracker source (T32, ADR-0087)", () => {
  const trk = (over: Partial<IncidentSourceCfg> = {}): IncidentSourceCfg =>
    ({ project: "p", kind: "tracker", env: "dev", url: "http://127.0.0.1:9", org: "acme", trackerProject: "shop", tokenEnv: "TRK_READ_VAR", timeoutMs: 1000, maxItems: 50, ...over });
  const list = [{ id: "7", shortId: "S-7", title: "Boom", culprit: "GET /x", count: "4", userCount: 2, firstSeen: T0 - H, lastSeen: T0 - 1000, metadata: { type: "Error" } }];
  const fetcher = (calls: string[]) => (async (url: string, init: { headers: Record<string, string> }) => {
    calls.push(`${url} ${init.headers.Authorization}`);
    return new Response(JSON.stringify(list));
  }) as never;

  test("an issue becomes an incident row; the token comes from the named env variable", async () => {
    const tokenValue = `t-${crypto.randomUUID()}`;
    const calls: string[] = [];
    const now = { t: T0 };
    const { led, tick } = make({ now, cfg: cfgOf({ sources: [trk()] }), env: { TRK_READ_VAR: tokenValue }, fetch: fetcher(calls) });
    await tick();
    expect(led.listIncidents({ limit: 10 })).toMatchObject([{ project: "p", source: "tracker", env: "dev", events: 4, title: "Boom" }]);
    expect(calls[0]).toContain(`Bearer ${tokenValue}`);
    expect(JSON.stringify(led.listEvents({ kind: "incident_opened" }))).not.toContain(tokenValue);
  });
  test("prod under never is refused with no request; under redacted the title is structured", async () => {
    const calls: string[] = [];
    const now = { t: T0 };
    const refused = make({ now, cfg: cfgOf({ sources: [trk({ env: "prod" })] }), env: { TRK_READ_VAR: "x" }, fetch: fetcher(calls) });
    await refused.tick();
    expect(calls).toEqual([]);
    expect(refused.led.listEvents({ kind: "incident_source_refused" })).toHaveLength(1);
    const ok2 = make({ now, cfg: cfgOf({ sources: [trk({ env: "prod" })] }, "redacted"), env: { TRK_READ_VAR: "x" }, fetch: fetcher(calls) });
    await ok2.tick();
    expect(ok2.led.listIncidents({ limit: 10 })[0]!.title).toBe("Error in GET /x");
  });
  test("a missing token is a source error, once a day", async () => {
    const now = { t: T0 };
    const { led, tick } = make({ now, cfg: cfgOf({ sources: [trk()] }), env: {}, fetch: fetcher([]) });
    await tick();
    expect(led.listEvents({ kind: "incident_source_error" })).toHaveLength(1);
  });
});
