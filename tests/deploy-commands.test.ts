import { beforeEach, describe, expect, test } from "bun:test";
import { handleCommand, policyRuleAdder, telegramCommands } from "../src/engine/commands";
import { createRegistry } from "../src/engine/registry";
import { openLedger, type Ledger } from "../src/engine/ledger";
import { openTrustStore } from "../src/engine/trust";
import { BUILTIN_DEFAULT_EFFECT, BUILTIN_RULES } from "../src/engine/policy";
import type { DeployRunner } from "../src/engine/deploy-runner";

const strip = (s: string) => s.replace(/[⁦⁩]/g, "");
const ADMIN = 1;
const OTHER = 2;

let ledger: Ledger;
let calls: string[];
let changed: number;
let frozen: boolean;
let proposals: any[];

function runner(): DeployRunner {
  return {
    async propose(p, c) {
      proposals.push([p, c]);
      if (frozen) return { ok: false, text: "Deploys are frozen." };
      return { ok: true, id: 7, state: "proposed", text: "Deploy #7 is proposed." };
    },
    async answer(id, a) { calls.push(`answer ${id} ${a.action} ${a.by}`); return { ok: true, text: `Deploy #${id} is cancelled.` }; },
    async tick() {},
    status(project) {
      return {
        frozen,
        targets: [{
          project: project ?? "shop", env: "prod", host: "h1", owner: "neo", hostFrozen: false, hostReachable: true,
          live: { sha: "abcdef1234567", digests: {}, at: 1 }, open: { id: 9, state: "proposed" },
          recent: Array.from({ length: 12 }, (_, i) => ({ id: 100 - i, state: "live" as const, sha: "abc", at: i })),
        }],
      };
    },
    freeze(on, by) { calls.push(`freeze ${on} ${by}`); frozen = on; return on ? "Deploys are frozen." : "Deploys are resumed."; },
    adopt(p, e, by) { calls.push(`adopt ${p} ${e} ${by}`); return { ok: true, text: "adopted" }; },
  };
}

function deps(over: Record<string, unknown> = {}): any {
  return {
    registry: createRegistry(), ledger, trust: openTrustStore(":memory:"),
    isAdmin: (c: number) => c === ADMIN,
    deploy: {
      runner: runner(),
      heartbeat: {
        async tick() {},
        async check(n: string) { calls.push(`check ${n}`); return `checked ${n}`; },
        acknowledge(n: string, by: string) { calls.push(`ack ${n} ${by}`); return `acknowledged ${n}`; },
      },
    },
    rulesChanged: () => { changed++; },
    audit: () => [{ id: "deploy.key.mode", status: "fail", detail: "bad", fix: "chmod" }, { id: "x", status: "ok", detail: "fine" }],
    ...over,
  };
}
const run = (text: string, chat = ADMIN, extra: Record<string, unknown> = {}) => handleCommand(text, chat, deps(extra))!;
const later = async (text: string, chat = ADMIN, extra: Record<string, unknown> = {}) => {
  const r = run(text, chat, extra);
  return r.later ? await r.later : r;
};

beforeEach(() => {
  ledger = openLedger(":memory:");
  calls = []; changed = 0; frozen = false; proposals = [];
});

describe("menu and help (S.5)", () => {
  test("deploy, hosts, rules and audit are in the / menu and /help", () => {
    const menu = telegramCommands().map((c) => c.command);
    for (const n of ["deploy", "hosts", "rules", "audit"]) expect(menu).toContain(n);
    const help = run("/help").text;
    for (const n of ["/deploy", "/hosts", "/rules", "/audit"]) expect(help).toContain(n);
  });
});

describe("admin only (S.5)", () => {
  for (const c of ["/deploy", "/deploy stop", "/deploy propose shop prod ready", "/hosts", "/hosts ack h1", "/rules", "/rules add deny tool Bash", "/audit"]) {
    test(`${c} refuses a non-admin and does nothing`, async () => {
      const r = await later(c, OTHER);
      expect(r.text).toContain("Admin only");
      expect(calls).toEqual([]);
      expect(proposals).toEqual([]);
      expect(ledger.policyRows().length).toBe(0);
    });
  }
  test("without the deploy wiring the commands say so", async () => {
    expect((await later("/deploy", ADMIN, { deploy: undefined })).text).toContain("unavailable");
    expect((await later("/hosts check h1", ADMIN, { deploy: undefined })).text).toContain("unavailable");
    expect((await later("/audit", ADMIN, { audit: undefined })).text).toContain("unavailable");
  });
});

describe("/deploy", () => {
  test("the overview shows the targets and the freeze", () => {
    const t = strip(run("/deploy").text);
    expect(t).toContain("shop");
    expect(t).toContain("prod");
    expect(t).toContain("abcdef1");
  });

  test("a project view lists at most 10 recent deploys", () => {
    const t = strip(run("/deploy shop prod").text);
    expect(t).toContain("#100");
    expect(t).toContain("#91");
    expect(t).not.toContain("#90");
  });

  test("propose passes sha, services and break-glass as the operator, and answers the runner's sentence", async () => {
    const r = await later('/deploy propose shop prod abc1234 web,api --break-glass "db is down"');
    expect(r.text).toContain("Deploy #7 is proposed.");
    const [p, c] = proposals[0];
    expect(p).toMatchObject({ project: "shop", env: "prod", ref: "abc1234", services: ["web", "api"], breakGlass: { reason: "db is down" } });
    expect(c.kind).toBe("operator");
    expect(typeof c.by).toBe("string");
  });

  test("propose with only services and no ref leaves ref unset (ready)", async () => {
    await later("/deploy propose shop prod web,api");
    expect(proposals[0][0].ref).toBeUndefined();
    expect(proposals[0][0].services).toEqual(["web", "api"]);
    await later("/deploy propose shop prod ready");
    expect(proposals[1][0].ref).toBe("ready");
  });

  test("propose refuses a bad env or missing words with a usage line, calling nothing", async () => {
    expect((await later("/deploy propose shop")).text).toContain("Usage");
    expect((await later("/deploy propose shop mars ready")).text).toContain("Usage");
    expect((await later('/deploy propose shop prod ready --break-glass')).text).toContain("reason");
    expect(proposals).toEqual([]);
  });

  test("rollback proposes a rollback", async () => {
    await later("/deploy rollback shop prod");
    expect(proposals[0][0]).toMatchObject({ project: "shop", env: "prod", kind: "rollback" });
    expect((await later("/deploy rollback shop")).text).toContain("Usage");
  });

  test("cancel answers the card with the cancel action", async () => {
    const r = await later("/deploy cancel 12");
    expect(r.text).toContain("cancelled");
    expect(calls[0]).toStartWith("answer 12 cancel ");
    expect((await later("/deploy cancel x")).text).toContain("Usage");
  });

  test("stop freezes, then a proposal is refused; resume lifts it (5.4.x freeze)", async () => {
    expect(run("/deploy stop").text).toContain("frozen");
    const refused = await later("/deploy propose shop prod ready");
    expect(refused.text).toContain("frozen");
    expect(run("/deploy resume").text).toContain("resumed");
    expect((await later("/deploy propose shop prod ready")).text).toContain("proposed");
  });
});

describe("/hosts", () => {
  test("lists every host with env, reachability, shim, disk and frozen", () => {
    ledger.ensureHostRow("h1", "prod", 1);
    ledger.upsertHostStatus("h1", { shimVersion: "1.2.0", diskFreeMb: 5000 }, 2);
    ledger.ensureHostRow("h2", "staging", 1);
    ledger.freezeHost("h2", "mismatch", 3);
    const t = strip(run("/hosts").text);
    expect(t).toContain("h1");
    expect(t).toContain("1.2.0");
    expect(t).toContain("5000");
    expect(t).toMatch(/h2.*frozen/);
  });
  test("check and ack call the heartbeat", async () => {
    expect((await later("/hosts check h1")).text).toContain("checked h1");
    expect(run("/hosts ack h1").text).toContain("acknowledged h1");
    expect(calls).toContain("ack h1 chat:1");
    expect((await later("/hosts check")).text).toContain("Usage");
  });
});

describe("/rules (7.4)", () => {
  test("lists floors as fixed, built-ins with their effect and operator rules", () => {
    ledger.ensureBuiltinRules(BUILTIN_RULES.map((n) => ({ ruleKey: n, matcher: { kind: "builtin", name: n }, effect: BUILTIN_DEFAULT_EFFECT[n] })), 1);
    const key = /op-\d+/.exec(run("/rules add deny program rsync").text)![0];
    const t = strip(run("/rules").text);
    expect(t).toContain("deploy-identity");
    expect(t).toContain("floor, fixed");
    expect(t).toContain("prod-endpoint");
    expect(t).toContain(key);
    expect(t).toContain("rsync");
  });

  test("set changes a built-in, records an event and recompiles; a floor is refused", () => {
    ledger.ensureBuiltinRules([{ ruleKey: "prod-endpoint", matcher: { kind: "builtin", name: "prod-endpoint" }, effect: "ask" }], 1);
    const r = run("/rules set prod-endpoint deny");
    expect(r.text).toContain("deny");
    expect(ledger.policyRows().find((x) => x.ruleKey === "prod-endpoint")?.effect).toBe("deny");
    expect(changed).toBe(1);
    const ev = ledger.listEvents({ kind: "policy_rule_changed" })[0];
    expect(ev.data).toMatchObject({ key: "prod-endpoint", from: "ask", to: "deny", by: "chat:1" });

    const floor = run("/rules set deploy-identity off");
    expect(floor.text).toContain("floor");
    expect(changed).toBe(1);
    expect(run("/rules set neo-env ask").text).toContain("floor");
    expect(run("/rules set nope deny").text).toContain("No rule");
    expect(run("/rules set prod-endpoint maybe").text).toContain("Usage");
    expect(ledger.policyRows().find((x) => x.ruleKey === "prod-endpoint")?.effect).toBe("deny");
  });

  test("add stores each matcher kind with key op-<n>, an event and a recompile", () => {
    for (const c of ["deny endpoint db.example.com", "ask program rsync shop", "deny path /etc/**", "ask tool WebFetch"]) {
      expect(run(`/rules add ${c}`).text).toMatch(/Rule op-\d+ added/);
    }
    const rows = ledger.policyRows().filter((r) => r.origin === "operator");
    expect(rows.every((r) => r.ruleKey === `op-${r.id}`)).toBe(true);
    expect(rows.map((r) => r.matcher)).toEqual([
      { kind: "endpoint", value: "db.example.com" }, { kind: "program", value: "rsync" }, { kind: "path", glob: "/etc/**" }, { kind: "tool", name: "WebFetch" },
    ]);
    expect(rows[1].project).toBe("shop");
    expect(rows[0].createdBy).toBe("chat:1");
    expect(changed).toBe(4);
    expect(ledger.listEvents({ kind: "policy_rule_changed" }).length).toBe(4);
  });

  test("add refuses a pattern, a bad effect, a bad kind and a missing value, storing nothing", () => {
    expect(run("/rules add deny program rm.*").text).toContain("exact name");
    expect(run("/rules add deny endpoint a|b").text).toContain("exact name");
    expect(run("/rules add deny tool Bash*").text).toContain("exact");
    expect(run("/rules add allow program rsync").text).toContain("Usage");
    expect(run("/rules add deny regex x").text).toContain("Usage");
    expect(run("/rules add deny program").text).toContain("Usage");
    expect(ledger.policyRows()).toEqual([]);
    expect(changed).toBe(0);
  });

  test("the reply is true about whether the change applies (spec §2)", () => {
    ledger.ensureBuiltinRules([{ ruleKey: "prod-endpoint", matcher: { kind: "builtin", name: "prod-endpoint" }, effect: "ask" }], 1);
    const withStatus = (mode: "off" | "observe" | "enforce", ok = true) => ({ rulesChanged: () => ({ mode, ok }) });
    expect(run("/rules set prod-endpoint deny", ADMIN, withStatus("off")).text).toContain("no effect while policy.prodRules is off");
    expect(run("/rules set prod-endpoint ask", ADMIN, withStatus("observe")).text).toContain("observe mode");
    expect(run("/rules set prod-endpoint deny", ADMIN, withStatus("enforce")).text).toContain("It applies now.");
    expect(run("/rules add deny program rsync", ADMIN, withStatus("off")).text).toContain("It applies now."); // operator rules always apply
    expect(run("/rules add deny program rsync2", ADMIN, withStatus("enforce", false)).text).toContain("could not be fully loaded");
    expect(run("/rules add deny program rsync3", ADMIN, { rulesChanged: undefined }).text).toContain("applies at the next start");
    expect(run("/rules add deny program rsync4", ADMIN, { rulesChanged: () => { throw new Error("x"); } }).text).toContain("could not be reloaded");
  });

  test("rm removes an operator rule only", () => {
    ledger.ensureBuiltinRules([{ ruleKey: "prod-endpoint", matcher: { kind: "builtin", name: "prod-endpoint" }, effect: "ask" }], 1);
    const key = /op-\d+/.exec(run("/rules add deny program rsync").text)![0];
    changed = 0;
    expect(run("/rules rm prod-endpoint").text).toContain("No operator rule");
    expect(run(`/rules rm ${key}`).text).toContain("removed");
    expect(changed).toBe(1);
    expect(ledger.policyRows().map((r) => r.ruleKey)).toEqual(["prod-endpoint"]);
    expect(ledger.listEvents({ kind: "policy_rule_changed" })[0].data).toMatchObject({ key, from: "deny", to: "removed" });
  });
});

describe("/audit (5.7.1)", () => {
  test("renders the checks and records an audit_run event with ids and statuses only", async () => {
    const t = (await later("/audit")).text;
    expect(t).toContain("deploy.key.mode");
    expect(t).toContain("FAIL");
    const ev = ledger.listEvents({ kind: "audit_run" })[0];
    expect(ev.data).toEqual({ checks: [{ id: "deploy.key.mode", status: "fail" }, { id: "x", status: "ok" }], by: "chat:1" });
  });
  test("a throwing audit answers plainly", async () => {
    const r = await later("/audit", ADMIN, { audit: () => { throw new Error("boom"); } });
    expect(r.text).toContain("could not run");
  });
});

describe("policyRuleAdder (the W7 seam)", () => {
  const WORK = "/work";
  test("a file tool becomes a path rule, scoped to the project, created by the proposal", () => {
    const add = policyRuleAdder({ ledger, workRoot: WORK, now: () => 5, changed: () => { changed++; } });
    const id = add({ folder: "/work/shop", tool: "Write", pattern: "infra/**", effect: "deny", createdBy: "proposal:att:42" });
    const row = ledger.policyRows().find((r) => r.origin === "operator")!;
    expect(id).toBe(row.id);
    expect(row.ruleKey).toBe(`op-${id}`);
    expect(row).toMatchObject({ matcher: { kind: "path", glob: "infra/**" }, effect: "deny", project: "shop", createdBy: "proposal:att:42" });
    expect(changed).toBe(1);
    expect(ledger.listEvents({ kind: "policy_rule_changed" })[0].data).toMatchObject({ key: `op-${id}`, by: "proposal:att:42" });
  });
  test("Bash becomes a program rule; a bare tool name a tool rule", () => {
    const add = policyRuleAdder({ ledger, workRoot: WORK, now: () => 5 });
    add({ folder: "/work/shop", tool: "Bash", pattern: "rsync", effect: "ask", createdBy: "proposal:att:1" });
    add({ folder: "/work/shop", tool: "WebFetch", pattern: "*", effect: "ask", createdBy: "proposal:att:2" });
    expect(ledger.policyRows().map((r) => r.matcher)).toEqual([{ kind: "program", value: "rsync" }, { kind: "tool", name: "WebFetch" }]);
  });
  test("an invalid rule, or a folder outside the work root, throws and stores nothing", () => {
    const add = policyRuleAdder({ ledger, workRoot: WORK, now: () => 5 });
    expect(() => add({ folder: "/work/shop", tool: "Bash", pattern: "rm -rf .*", effect: "deny", createdBy: "p" })).toThrow();
    expect(() => add({ folder: "/other/shop", tool: "Bash", pattern: "rsync", effect: "deny", createdBy: "p" })).toThrow();
    expect(() => add({ folder: "/work/shop", tool: "WebFetch", pattern: "https://x", effect: "deny", createdBy: "p" })).toThrow();
    expect(ledger.policyRows()).toEqual([]);
  });
});
