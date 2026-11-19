// ADR-0115 P1b T12 (spec §6 1.7, S7.4, S7.5): the `acceptance` tool on the company tools — attachment, a call that
// writes the todo's items and one event, an invalid call that writes nothing, and git errors read as "edited".
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CUSTOMER_CHAT, neoMcpServers, type DispatchDeps } from "../src/engine/dispatch";
import { ingressToolDeps, type IngressDeps } from "../src/engine/ingress";
import { openLedger, type Ledger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { DEFAULT_VERIFY_CFG, type VerifyCfg } from "../src/engine/verify-cfg";
import type { VerifyHub } from "../src/engine/verify-hub";
import type { Frozen } from "../src/engine/verify-policy";

type Res = { content: Array<{ text?: string }>; isError?: boolean };
type Tool = { handler: (a: Record<string, unknown>, x: unknown) => Promise<Res> };
const text = (r: Res) => r.content.map((c) => c.text ?? "").join("");
const regOf = (servers: Record<string, unknown>) => (servers.neo as { instance: { _registeredTools: Record<string, Tool> } }).instance._registeredTools;

function repo(): { dir: string; head: string; sh: (...a: string[]) => string } {
  const dir = mkdtempSync(join(tmpdir(), "neo-acc-"));
  const sh = (...a: string[]) => new TextDecoder().decode(Bun.spawnSync(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...a]).stdout).trim();
  sh("init", "-q");
  writeFileSync(join(dir, "a.txt"), "x");
  sh("add", "."); sh("commit", "-q", "-m", "one");
  return { dir, head: sh("rev-parse", "HEAD"), sh };
}
const frozen: Frozen = { kind: "frozen", hash: "h", policy: { checks: [{ name: "unit", argv: ["bun", "test"] }], programs: ["bun"], paths: { docs: ["docs/**", "**/*.md"] } } as never };

function hubWith(cfg: Partial<VerifyCfg>): VerifyHub {
  const full: VerifyCfg = { ...DEFAULT_VERIFY_CFG, ...cfg };
  return { modeFor: () => "observe", recordClaim: () => {}, acceptancePrograms: () => ["bun"], cfg: () => full } as unknown as VerifyHub;
}
const on = { acceptance: { ...DEFAULT_VERIFY_CFG.acceptance, workerItems: true } };
function deps(ledger: Ledger, over: Partial<DispatchDeps> = {}): DispatchDeps {
  return {
    ledger, registry: createRegistry(), meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }), trust: openTrustStore(":memory:"),
    reply: () => {}, askApproval: async () => "deny" as const, todo: { submit: async () => "queued" } as never, ...over,
  } as DispatchDeps;
}
const opts = (folder: string, todoId: number | undefined, base?: string) => ({
  dispatch: false, folder, orderId: "o1", projectName: "proj",
  verify: { mode: "observe" as const, frozen, ...(todoId !== undefined ? { acceptance: { todoId, workKind: "ui" as const, ...(base ? { baseSha: base } : {}) } } : {}) },
});

describe("acceptance tool (S7.4)", () => {
  test("S7.4 attached only with hub, mode ≠ off, workerItems, todo id; absent on consult, CUSTOMER_CHAT, ingress deps", () => {
    const ledger = openLedger(":memory:");
    const hub = hubWith(on);
    expect(regOf(neoMcpServers(deps(ledger, { verify: hub }), 1, opts("/tmp", 3)))["acceptance"]).toBeDefined();
    expect(regOf(neoMcpServers(deps(ledger), 1, opts("/tmp", 3)))["acceptance"]).toBeUndefined(); // no hub
    expect(regOf(neoMcpServers(deps(ledger, { verify: hub }), 1, { ...opts("/tmp", 3), verify: undefined }))["acceptance"]).toBeUndefined(); // mode off
    expect(regOf(neoMcpServers(deps(ledger, { verify: hubWith({}) }), 1, opts("/tmp", 3)))["acceptance"]).toBeUndefined(); // knob off
    expect(regOf(neoMcpServers(deps(ledger, { verify: hub }), 1, opts("/tmp", undefined)))["acceptance"]).toBeUndefined(); // no todo
    expect(regOf(neoMcpServers(deps(ledger, { verify: hub }), CUSTOMER_CHAT, opts("/tmp", 3)))["acceptance"]).toBeUndefined();
    expect(regOf(neoMcpServers(deps(ledger, { verify: hub }), 1, { ...opts("/tmp", 3), profile: "consult" } as never))["acceptance"]).toBeUndefined();
    const d = ingressToolDeps({ ...deps(ledger, { verify: hub }), cfg: { workRoot: "/tmp" } } as unknown as IngressDeps);
    expect(regOf(neoMcpServers(d, 1, opts("/tmp", 3)))["acceptance"]).toBeUndefined();
    // A project override wins over the global knob.
    const proj = hubWith({ projects: { proj: { acceptance: { workerItems: true } } } });
    expect(regOf(neoMcpServers(deps(ledger, { verify: proj }), 1, opts("/tmp", 3)))["acceptance"]).toBeDefined();
  });
});

describe("acceptance tool calls (S7.5)", () => {
  const setup = (cfg: Partial<VerifyCfg> = on) => {
    const r = repo();
    const ledger = openLedger(":memory:");
    const t = ledger.addTodo({ project: "proj", folder: r.dir, brief: "b", workClass: "interactive", createdBy: "operator",
      acceptance: [{ id: "a1", text: "operator item", kind: "required-human", origin: "operator" }] } as never);
    const tool = regOf(neoMcpServers(deps(ledger, { verify: hubWith(cfg) }), 1, opts(r.dir, t.id, r.head)))["acceptance"]!;
    return { r, ledger, t, tool };
  };
  test("S7.5 a call writes the items and one event; an invalid call writes nothing", async () => {
    const { ledger, t, tool } = setup();
    const res = await tool.handler({ items: [{ text: "bun test passes", kind: "required-auto", check: ["bun", "test"] }, { text: "a note", kind: "info" }] }, {});
    expect(res.isError).toBeFalsy();
    expect(text(res)).toContain("a2 required-auto agreed");
    const items = ledger.todoById(t.id)!.acceptance!;
    expect(items.map((i) => [i.id, i.origin, i.phase])).toEqual([["a1", "operator", undefined], ["a2", "worker", "agreed"], ["a3", "worker", "agreed"]]);
    const ev = ledger.listEvents({ kind: "acceptance_proposed", orderId: "o1" });
    expect(ev).toHaveLength(1);
    expect(ev[0]!.data).toMatchObject({ added: ["a2", "a3"], late: [], codeEdited: false });

    const bad = await tool.handler({ items: [{ text: "x", kind: "required-auto", check: ["rm", "-rf", "/"] }] }, {});
    expect(bad.isError).toBe(true);
    expect(ledger.todoById(t.id)!.acceptance).toEqual(items);
    expect(ledger.listEvents({ kind: "acceptance_proposed", orderId: "o1" })).toHaveLength(1);
    const human = await tool.handler({ items: [{ text: "ask Neo", kind: "required-human" }] }, {});
    expect(human.isError).toBe(true); // workerHuman is off
    const tester = await tool.handler({ items: [{ text: "page shows it", kind: "required-tester", surface: "ui", visible: true }] }, {});
    expect(tester.isError).toBe(true); // tester off
  });
  test("after a code edit: additions only, marked late; ids keep items in place", async () => {
    const { r, ledger, t, tool } = setup();
    await tool.handler({ items: [{ text: "one", kind: "info" }, { text: "two", kind: "info" }] }, {});
    writeFileSync(join(r.dir, "docs.md"), "notes"); // a docs path is not a code edit
    const docs = await tool.handler({ items: [{ text: "two", kind: "info" }, { text: "one", kind: "info" }] }, {});
    expect(text(docs)).not.toContain("additions only");
    writeFileSync(join(r.dir, "src.ts"), "x");
    const res = await tool.handler({ items: [{ id: "a3", text: "two", kind: "info" }, { id: "a2", text: "one", kind: "info" }, { text: "three", kind: "info" }] }, {});
    expect(res.isError).toBeFalsy();
    expect(text(res)).toContain("a4 info late");
    expect(ledger.todoById(t.id)!.acceptance!.map((i) => i.id)).toEqual(["a1", "a3", "a2", "a4"]);
    const drop = await tool.handler({ items: [{ text: "one", kind: "info" }] }, {});
    expect(drop.isError).toBe(true);
    const evs = ledger.listEvents({ kind: "acceptance_proposed", orderId: "o1" });
    expect(evs).toHaveLength(3);
    expect(evs.find((e) => (e.data as { codeEdited?: boolean }).codeEdited === true)!.data).toMatchObject({ added: ["a4"], late: ["a4"], codeEdited: true });
  });
  test("a commit since the base counts as an edit", async () => {
    const { r, ledger, t, tool } = setup();
    writeFileSync(join(r.dir, "src.ts"), "x");
    r.sh("add", "."); r.sh("commit", "-q", "-m", "two");
    await tool.handler({ items: [{ text: "one", kind: "info" }] }, {});
    expect(ledger.todoById(t.id)!.acceptance!.at(-1)!.phase).toBe("late");
  });
  test("git error → treated as edited", async () => {
    const ledger = openLedger(":memory:");
    const dir = mkdtempSync(join(tmpdir(), "neo-acc-nogit-"));
    const t = ledger.addTodo({ project: "proj", folder: dir, brief: "b", workClass: "interactive", createdBy: "operator" } as never);
    const tool = regOf(neoMcpServers(deps(ledger, { verify: hubWith(on) }), 1, opts(dir, t.id, "abc1234")))["acceptance"]!;
    const res = await tool.handler({ items: [{ text: "one", kind: "info" }] }, {});
    expect(res.isError).toBeFalsy();
    expect(ledger.todoById(t.id)!.acceptance![0]!.phase).toBe("late");
  });
});
