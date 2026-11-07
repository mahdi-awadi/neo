// ADR-0093 CF.22: both frontends give customer work the queue and its own launcher.
import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createTelegramBot } from "../src/frontends/telegram";
import { loadConfig } from "../src/config";
import { openLedger } from "../src/engine/ledger";
import { openAdminStore } from "../src/engine/admin";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { createTodoQueue, type TodoLauncher, type TodoQueue } from "../src/engine/todo-queue";
import { CUSTOMER_CHAT } from "../src/engine/dispatch";
import { NO_DISPATCHER } from "../src/engine/customer-session";

const made: string[] = [];
afterAll(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));
const botInfo = { id: 1, is_bot: true, first_name: "Neo", username: "neo_bot", can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false } as never;

test("CF.22 telegram sets both launchers; the customer one is the customer path with the queue", () => {
  const root = mkdtempSync(join(tmpdir(), "neo-cw-"));
  made.push(root);
  const ledger = openLedger(":memory:");
  const registry = createRegistry();
  const admin = openAdminStore(":memory:");
  admin.claimAdmin(42);
  const cfg = { ...loadConfig(mkdtempSync(join(tmpdir(), "neo-cw-cfg-"))), telegramToken: "123456:TESTTOKEN", telegramAllowFrom: [], decisionsChatId: undefined };
  const queue = createTodoQueue({ ledger, registry, onFailure: () => "continue" });
  let op: (() => TodoLauncher | undefined) | undefined;
  let cu: (() => TodoLauncher | undefined) | undefined;
  const spy = new Proxy(queue, {
    get(t, k) {
      if (k === "setLauncher") return (fn: typeof op) => void (op = fn);
      if (k === "setCustomerLauncher") return (fn: typeof cu) => void (cu = fn);
      return (t as never)[k];
    },
  }) as TodoQueue;
  createTelegramBot(cfg, ledger, admin, registry, createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }), openTrustStore(":memory:"), undefined, undefined, undefined, { todo: spy }, undefined, { botInfo, client: { fetch: (async () => new Response("{}")) as never } });
  expect(op).toBeDefined();
  expect(cu).toBeDefined();
  expect(op!()?.replyChat).toBe(42);
  const l = cu!()!;
  expect(l.replyChat).toBe(CUSTOMER_CHAT);
  // The customer run's queue handle can only submit (ADR-0093 review fix).
  expect(typeof l.deps.todo?.submit).toBe("function");
  expect((l.deps.todo as unknown as Record<string, unknown>).list).toBeUndefined();
  expect((l.deps.todo as unknown as Record<string, unknown>).cancel).toBeUndefined();
  expect(l.deps.dispatcher).toBe(NO_DISPATCHER);
  expect(l.deps.trust.isTrusted("/home/gold")).toBe(false);
  expect(l.deps.postDecision).toBeUndefined();
});

test("CF.22 the web ingress and the telegram inbox drafting deps carry the queue", () => {
  const web = readFileSync(join(import.meta.dir, "../src/frontends/web.ts"), "utf8");
  const tg = readFileSync(join(import.meta.dir, "../src/frontends/telegram.ts"), "utf8");
  const ingressCall = web.slice(web.indexOf("runCompanyBrief(body.brief.trim()"), web.indexOf("// --- machine-to-machine: POST /inbox"));
  expect(ingressCall).toContain("todo: deps.engine.todo");
  const brief = tg.slice(tg.indexOf("const briefDeps ="), tg.indexOf("// Receive a document or photo"));
  expect(brief).toContain("todo: reload?.todo");
});

test("CH.27 the web ingress passes the reload lifecycle and the API cooldown so customer work does not start in a drain", () => {
  const web = readFileSync(join(import.meta.dir, "../src/frontends/web.ts"), "utf8");
  const ingressCall = web.slice(web.indexOf("runCompanyBrief(body.brief.trim()"), web.indexOf("// --- machine-to-machine: POST /inbox"));
  expect(ingressCall).toContain("lifecycle: deps.engine.lifecycle");
  expect(ingressCall).toContain("cooldown: deps.engine.cooldown");
  const tg = readFileSync(join(import.meta.dir, "../src/frontends/telegram.ts"), "utf8");
  const brief = tg.slice(tg.indexOf("const briefDeps ="), tg.indexOf("// Receive a document or photo"));
  expect(brief).toContain("lifecycle: reload?.lifecycle");
  expect(brief).toContain("cooldown: reload?.cooldown");
});

test("CH.28 a web-only engine gets the customer launcher too; an existing one is not replaced", async () => {
  const { createWebApp } = await import("../src/frontends/web");
  const { createSessionStore } = await import("../src/engine/web-session");
  const ledger = openLedger(":memory:");
  const registry = createRegistry();
  const queue = createTodoQueue({ ledger, registry, onFailure: () => "continue" });
  let set = 0;
  let cu: (() => TodoLauncher | undefined) | undefined;
  const spy = new Proxy(queue, {
    get(t, k) {
      if (k === "setCustomerLauncher") return (fn: typeof cu, o?: { ifUnset?: boolean }) => { set++; if (!(o?.ifUnset && cu)) cu = fn; };
      return (t as never)[k];
    },
  }) as TodoQueue;
  const cfg = loadConfig(mkdtempSync(join(tmpdir(), "neo-cw-cfg-")));
  const mk = () => createWebApp({ engine: { cfg, ledger, registry, meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }), trust: openTrustStore(":memory:"), todo: spy }, botToken: "1:T", botUsername: "b", sessions: createSessionStore({ secret: "s", ttlSec: 100 }), admin: openAdminStore(":memory:") });
  mk();
  expect(cu).toBeDefined();
  expect(cu!()?.replyChat).toBe(CUSTOMER_CHAT);
  const first = cu;
  mk();
  expect(cu).toBe(first); // ifUnset: the second app did not replace it
  expect(set).toBe(2);
});
