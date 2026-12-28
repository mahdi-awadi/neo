import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleCommand, selectProject, killProject, telegramCommands } from "../src/engine/commands";
import { createRegistry } from "../src/engine/registry";
import { openLedger } from "../src/engine/ledger";
import { openTrustStore } from "../src/engine/trust";
import { openInbox } from "../src/engine/inbox";
import { DEFAULT_TOOL_CONTROL_CFG } from "../src/engine/tool-control";
import { REPLAY_CHAT } from "../src/engine/chats";
import { recordSessionWindow } from "../src/engine/context-policy";
import type { Order, Provider } from "../src/types";

function order(over: Partial<Order> = {}): Order {
  return {
    id: over.id ?? crypto.randomUUID(),
    source: "neo",
    folder: over.folder ?? "/proj/app",
    task: over.task ?? "do the thing",
    chatId: over.chatId ?? 1,
    createdAt: 1,
  };
}
function deps(
  over: {
    registry?: ReturnType<typeof createRegistry>;
    ledger?: ReturnType<typeof openLedger>;
    usage?: any;
    inbox?: ReturnType<typeof openInbox>;
    cfg?: { providers: { ownWork: Provider; customerWork: Provider } };
    now?: () => number;
  } = {},
) {
  return {
    registry: over.registry ?? createRegistry(),
    ledger: over.ledger ?? openLedger(":memory:"),
    usage: over.usage as any,
    trust: openTrustStore(":memory:"),
    inbox: over.inbox,
    cfg: over.cfg,
    now: over.now ?? (() => 100000),
  };
}

function fakeUsage(over: { hourly?: number; daily?: number; weekly?: number; rateLimits?: any[] } = {}) {
  const w = (consumedTokens: number) => ({ consumedTokens, consumedInput: 0, consumedOutput: 0, capTokens: null, remaining: null });
  return {
    snapshot: () => ({
      perWindow: { hourly: w(over.hourly ?? 41_800_000), daily: w(over.daily ?? 1_100_000_000), weekly: w(over.weekly ?? 5_000_000_000) },
      contextOccupancy: 477_000,
      weeklyResetAt: Date.parse("2026-06-22T10:00:00.000Z"),
      rateLimits: over.rateLimits ?? [],
      turnCount: 100,
      computedAt: 0,
    }),
  };
}

test("/inbox lists queued customer messages newest-first with tappable entries", () => {
  const inbox = openInbox(":memory:");
  inbox.record({ from: "a@x.com", fromName: "Ann", subject: "Quote?", text: "How much?" }, 1000);
  const b = inbox.record({ from: "b@x.com", subject: "Refund", text: "please" }, 2000);
  const res = handleCommand("/inbox", 1, deps({ inbox }))!;
  expect(res.text).toContain("Ann");
  expect(res.text).toContain("Refund");
  expect(res.inbox?.map((i) => i.id)).toEqual([b.id, inbox.list()[1].id]); // newest first
});

test("/inbox reports an empty inbox", () => {
  const res = handleCommand("/inbox", 1, deps({ inbox: openInbox(":memory:") }))!;
  expect(res.text.toLowerCase()).toContain("empty");
  expect(res.inbox).toEqual([]);
});

test("/inbox degrades gracefully when no inbox is wired", () => {
  expect(handleCommand("/inbox", 1, deps())!.text.toLowerCase()).toContain("unavailable");
});

test("/help lists the available commands including /open", () => {
  const out = handleCommand("/help", 1, deps())!.text;
  expect(out).toContain("/open");
  expect(out).toContain("/list");
  expect(out).toContain("/kill");
  expect(out).toContain("/trust [<project-or-folder>] [on|off]");
});

test("/list shows open projects with name, folder, status, and task", () => {
  const registry = createRegistry();
  registry.add(order({ folder: "/proj/app", task: "add tests to math" }), 1000);
  const out = handleCommand("/list", 1, deps({ registry }))!.text;
  expect(out).toContain("app");
  expect(out).toContain("/proj/app");
  expect(out).toContain("add tests");
});

test("/list hides replay sessions but the registry still holds them", () => {
  const registry = createRegistry();
  registry.add(order({ folder: "/proj/app", task: "real work" }), 1000);
  registry.add(order({ folder: "/proj/replayed", task: "replay task", chatId: REPLAY_CHAT }), 1000);
  const out = handleCommand("/list", 1, deps({ registry }))!.text;
  expect(out).toContain("/proj/app");
  expect(out).not.toContain("replayed");
  expect(registry.list()).toHaveLength(2);
  const only = createRegistry();
  only.add(order({ folder: "/proj/replayed", chatId: REPLAY_CHAT }), 1000);
  expect(handleCommand("/list", 1, deps({ registry: only }))!.text.toLowerCase()).not.toContain("replayed");
});

test("/list reports none when there are no open projects", () => {
  expect(handleCommand("/list", 1, deps())!.text.toLowerCase()).toContain("no open projects");
});

test("/status is an alias of /list", () => {
  const registry = createRegistry();
  registry.add(order({ folder: "/p/x" }), 1);
  const d = deps({ registry });
  expect(handleCommand("/status", 1, d)!.text).toBe(handleCommand("/list", 1, d)!.text);
});

test("there is NO budget/dollar readout anymore", () => {
  const registry = createRegistry();
  registry.add(order(), 1);
  const out = handleCommand("/list", 1, deps({ registry }))!.text;
  expect(out).not.toContain("$");
  expect(out.toLowerCase()).not.toContain("budget");
});

test("/kill interrupts a named session and drops it", () => {
  const registry = createRegistry();
  const o = order({ folder: "/p/app" });
  registry.add(o, 1);
  let interrupted = false;
  registry.attachControl(o.id, { followUp: () => {}, interrupt: async () => void (interrupted = true) });
  const out = handleCommand("/kill app", 1, deps({ registry }))!.text;
  expect(out).toContain("Killed");
  expect(interrupted).toBe(true);
  expect(registry.findByName("app")).toBeUndefined();
});

test("/kill an unknown name returns a friendly error; no name returns usage", () => {
  expect(handleCommand("/kill ghost", 1, deps())!.text).toContain("not found");
  expect(handleCommand("/kill", 1, deps())!.text.toLowerCase()).toContain("usage");
});

test("/use addresses a project for ONE message and /list marks it", () => {
  const registry = createRegistry();
  registry.add(order({ folder: "/p/alpha", chatId: 1 }), 1);
  registry.add(order({ folder: "/p/beta", chatId: 1 }), 2);
  const d = deps({ registry });
  const msg = handleCommand("/use alpha", 1, d)!.text.toLowerCase();
  expect(msg).toContain("alpha");
  expect(msg).toContain("next message"); // one-shot phrasing
  expect(registry.getFocus(1)).toMatchObject({ mode: "once" });
  const list = handleCommand("/list", 1, d)!.text;
  const alphaLine = list.split("\n").find((l) => l.includes("alpha"))!;
  const betaLine = list.split("\n").find((l) => l.includes("beta"))!;
  expect(alphaLine).toContain("▶"); // one-shot focus marker
  expect(betaLine).not.toContain("▶");
});

test("/pin holds a project across messages; /unpin returns to the company", () => {
  const registry = createRegistry();
  registry.add(order({ folder: "/p/alpha", chatId: 1 }), 1);
  const d = deps({ registry });
  expect(handleCommand("/pin alpha", 1, d)!.text.toLowerCase()).toContain("pinned");
  expect(registry.getFocus(1)).toMatchObject({ mode: "pinned" });
  const list = handleCommand("/list", 1, d)!.text;
  expect(list.split("\n").find((l) => l.includes("alpha"))!).toContain("📌");
  expect(handleCommand("/unpin", 1, d)!.text.toLowerCase()).toContain("company");
  expect(registry.getFocus(1)).toBeUndefined();
});

test("/company is an alias for /unpin", () => {
  const registry = createRegistry();
  const a = registry.add(order({ folder: "/p/alpha", chatId: 1 }), 1);
  registry.setFocus(1, a.id, "pinned");
  const d = deps({ registry });
  handleCommand("/company", 1, d);
  expect(registry.getFocus(1)).toBeUndefined();
});

test("/use and /pin on an unknown project are friendly errors", () => {
  expect(handleCommand("/use ghost", 1, deps())!.text).toContain("not found");
  expect(handleCommand("/pin ghost", 1, deps())!.text).toContain("not found");
});

test("/recent shows recent orders with their outcomes", () => {
  const ledger = openLedger(":memory:");
  ledger.recordOrder(order({ id: "a", folder: "/p/alpha", task: "add tests", createdAt: 1 }));
  ledger.recordOutcome("a", "done", "added 3 tests");
  ledger.recordOrder(order({ id: "b", folder: "/p/beta", task: "fix bug", createdAt: 2 }));
  const out = handleCommand("/recent", 1, deps({ ledger }))!.text;
  expect(out).toContain("alpha");
  expect(out).toContain("add tests");
  expect(out).toContain("done");
  expect(out).toContain("beta"); // newest, still pending
});

test("/recent with no orders reports none", () => {
  expect(handleCommand("/recent", 1, deps())!.text.toLowerCase()).toContain("no orders");
});

test("/events renders recent engine events newest-first; a kind arg filters", () => {
  const ledger = openLedger(":memory:");
  ledger.recordEvent("dispatch_start", { folder: "/p/gold", data: { project: "gold" }, at: 1 });
  ledger.recordEvent("api_retry", { folder: "/p/safari", data: { project: "safari", attempt: 1, delayMs: 30000 }, at: 2 });
  const all = handleCommand("/events", 1, deps({ ledger }))!.text;
  expect(all).toContain("api_retry");
  expect(all).toContain("dispatch_start");
  expect(all).toContain("safari"); // folder basename surfaced
  const filtered = handleCommand("/events api_retry", 1, deps({ ledger }))!.text;
  expect(filtered).toContain("api_retry");
  expect(filtered).not.toContain("dispatch_start");
});

test("/events with no events shows a friendly line", () => {
  expect(handleCommand("/events", 1, deps())!.text.toLowerCase()).toContain("no events");
});

test("/events is advertised in telegramCommands", () => {
  expect(telegramCommands().some((c) => c.command === "events")).toBe(true);
});

test("/sdk reports and switches the own-work SDK provider", () => {
  const cfg = { providers: { ownWork: "subscription" as Provider, customerWork: "gemini" as Provider } };
  const d = deps({ cfg });

  expect(handleCommand("/sdk", 1, d)!.text).toContain("Claude Agent SDK");
  const codex = handleCommand("/sdk codex", 1, d)!;
  expect(codex.text).toContain("OpenAI Codex SDK");
  expect(codex.sdk?.provider).toBe("codex");
  expect(cfg.providers.ownWork).toBe("codex");

  const claude = handleCommand("/sdk claude", 1, d)!;
  expect(claude.text).toContain("Claude Agent SDK");
  expect(claude.sdk?.provider).toBe("subscription");
  expect(cfg.providers.ownWork).toBe("subscription");
});

test("/sdk accepts Telegram's @bot suffix", () => {
  const cfg = { providers: { ownWork: "subscription" as Provider, customerWork: "gemini" as Provider } };

  const result = handleCommand("/sdk@neo_bot codex", 1, deps({ cfg }))!;

  expect(result.sdk?.provider).toBe("codex");
  expect(cfg.providers.ownWork).toBe("codex");
});

test("/sdk selects API credits explicitly and claude restores subscription billing", () => {
  const cfg = { providers: { ownWork: "subscription" as Provider, customerWork: "gemini" as Provider }, workerEnv: { NEO_CLAUDE_API_KEY: "test-only-key" } };
  const d = deps({ cfg });
  const api = handleCommand("/sdk claude-api", 1, d)!;
  expect(api.sdk).toMatchObject({ provider: "subscription", choice: "claude-api", claudeBilling: "api" });
  expect(api.text).toContain("API credits");
  expect(handleCommand("/sdk", 1, d)!.sdk?.choice).toBe("claude-api");
  expect(handleCommand("/sdk claude", 1, d)!.sdk?.claudeBilling).toBe("subscription");
});

test("/sdk rejects unknown or customer-only providers without changing config", () => {
  const cfg = { providers: { ownWork: "subscription" as Provider, customerWork: "gemini" as Provider } };
  const out = handleCommand("/sdk gemini", 1, deps({ cfg }))!;
  expect(out.text).toContain("Unknown SDK");
  expect(out.text).toContain("claude or codex");
  expect(cfg.providers.ownWork).toBe("subscription");
});

test("/sdk is advertised in telegramCommands", () => {
  expect(telegramCommands().some((c) => c.command === "sdk")).toBe(true);
});

test("/usage renders hourly/daily/weekly token usage + weekly reset, no dollars", () => {
  const out = handleCommand("/usage", 1, deps({ usage: fakeUsage() }))!.text;
  expect(out).toContain("41.8M");
  expect(out).toContain("1.1B");
  expect(out).toContain("5.0B");
  expect(out.toLowerCase()).toContain("weekly");
  expect(out).toContain("resets");
  expect(out).not.toContain("$"); // measured tokens, not a dollar budget
});

test("/usage degrades gracefully when no meter is wired", () => {
  expect(handleCommand("/usage", 1, deps())!.text.toLowerCase()).toContain("unavailable");
});

test("/usage shows reported status and utilization without inferring available quota", () => {
  const usage = fakeUsage({
    rateLimits: [
      { status: "allowed", rateLimitType: "five_hour", resetsAt: 1781923200 },
      { status: "allowed_warning", rateLimitType: "seven_day", resetsAt: 1782000000, utilization: 0.88 },
    ],
  });
  const out = handleCommand("/usage", 1, deps({ usage }))!.text;
  expect(out).toContain("5-hour");
  expect(out.toLowerCase()).toContain("within limit"); // five_hour, no utilization sent
  expect(out).toContain("7-day");
  expect(out).toContain("88% used"); // seven_day utilization 0.88
  expect(out).not.toContain("% left");
  expect(out).toContain("Age unknown");
});

test("/list returns selectable projects with the active one flagged", () => {
  const registry = createRegistry();
  registry.add(order({ folder: "/p/alpha", chatId: 1 }), 1);
  const b = registry.add(order({ folder: "/p/beta", chatId: 1 }), 2);
  registry.setFocus(1, b.id, "once");
  const res = handleCommand("/list", 1, deps({ registry }))!;
  expect(res.select?.map((s) => s.label)).toEqual(["alpha", "beta"]);
  const beta = res.select?.find((s) => s.label === "beta");
  expect(beta?.active).toBe(true);
  expect(beta?.id).toBe(b.id);
  expect(beta?.folder).toBe("/p/beta");
  expect(beta?.status).toBe("running");
});

test("killProject interrupts + removes the session and returns the refreshed list", () => {
  const registry = createRegistry();
  const a = registry.add(order({ folder: "/p/alpha", chatId: 1 }), 1);
  registry.add(order({ folder: "/p/beta", chatId: 1 }), 2);
  let interrupted = false;
  registry.attachControl(a.id, { followUp: () => {}, interrupt: async () => void (interrupted = true) });
  const res = killProject(a.id, 1, deps({ registry }), { surface: "telegram" });
  expect(interrupted).toBe(true);
  expect(registry.get(a.id)).toBeUndefined();
  expect(res.select?.map((s) => s.label)).toEqual(["beta"]);
});

test("selectProject sets the active project and returns the refreshed list", () => {
  const registry = createRegistry();
  const a = registry.add(order({ folder: "/p/alpha", chatId: 1 }), 1);
  registry.add(order({ folder: "/p/beta", chatId: 1 }), 2);
  const res = selectProject(a.id, 1, deps({ registry }));
  expect(registry.findByChat(1)?.id).toBe(a.id);
  expect(res.select?.find((s) => s.label === "alpha")?.active).toBe(true);
});

test("returns null for /open and unknown input so the pipeline handles them", () => {
  expect(handleCommand("/open /x do it", 1, deps())).toBeNull();
  expect(handleCommand("just chatting", 1, deps())).toBeNull();
});

test("killProject refuses to kill the default company project", () => {
  const registry = createRegistry();
  const o = order({ id: "company", folder: "/home/neo/agent", chatId: -1 });
  registry.add(o, 0);
  registry.setDefault(o.id);
  const d = deps({ registry });

  const result = killProject("company", 1, d, { surface: "telegram" });

  expect(result.text).toContain("always-on");
  expect(registry.get("company")).toBeDefined(); // not removed
});

test("/trust on trusts the company when it is the fallback target, then /trust off untrusts", () => {
  const registry = createRegistry();
  const o = order({ id: "company", folder: "/home/neo/agent", chatId: -1 });
  registry.add(o, 0);
  registry.setDefault(o.id); // free-text falls back to the company
  const trust = openTrustStore(":memory:");
  const d = { registry, ledger: openLedger(":memory:"), trust, now: () => 1 };

  expect(handleCommand("/trust on", 5, d)!.text).toContain("🔓");
  expect(trust.isTrusted("/home/neo/agent")).toBe(true);
  expect(handleCommand("/trust", 5, d)!.text).toContain("trusted");
  expect(handleCommand("/trust off", 5, d)!.text).toContain("🔒");
  expect(trust.isTrusted("/home/neo/agent")).toBe(false);
});

for (const mode of ["on", "off", ""] as const) {
  test(`/trust ${mode || "status"} separates governor trust from active Codex permissions without touching its session`, () => {
    const registry = createRegistry();
    const session = registry.add(order({ folder: "/workspace/adminli", chatId: 5 }), 1);
    registry.setSdkSessionId(session.id, "same-codex-thread", "codex");
    registry.setFocus(5, session.id, "pinned");
    const calls: string[] = [];
    registry.attachControl(session.id, {
      followUp() { calls.push("followUp"); },
      async interrupt() { calls.push("interrupt"); },
      close() { calls.push("close"); },
      switchProvider() { calls.push("switchProvider"); },
      queued() { calls.push("queued"); return 2; },
      active() { calls.push("active"); return true; },
    });
    const before = structuredClone(registry.list());
    const d = deps({ registry });
    if (mode === "off") d.trust.setTrust(session.order.folder, true);

    const text = handleCommand(`/trust ${mode}`, 5, d)!.text;

    expect(text).toContain("governor");
    expect(text).toContain("active turn");
    expect(text).toContain("running engine");
    expect(text).toContain("Docker");
    expect(text).toContain("without the Codex sandbox");
    expect(text).not.toContain("remains unverified");
    expect(text).not.toContain("actions will prompt again");
    expect(d.trust.isTrusted(session.order.folder)).toBe(mode === "on");
    expect(calls).toEqual([]);
    expect(registry.list()).toEqual(before);
    expect(registry.getFocus(5)).toMatchObject({ session: { id: session.id }, mode: "pinned" });
  });
}

test("/trust on then /trust toggles and reports trust when a project is explicitly selected", () => {
  const registry = createRegistry();
  const company = order({ id: "company", folder: "/home/neo/agent", chatId: -1 });
  registry.add(company, 0);
  registry.setDefault(company.id);
  const proj = order({ id: "proj1", folder: "/home/neo/myproject", chatId: 5 });
  registry.add(proj, 0);
  registry.setFocus(5, proj.id, "once"); // chatId 5 has explicitly selected proj1
  const trust = openTrustStore(":memory:");
  const d = { registry, ledger: openLedger(":memory:"), trust, now: () => 1 };

  expect(handleCommand("/trust on", 5, d)!.text).toContain("🔓");
  expect(trust.isTrusted("/home/neo/myproject")).toBe(true);
  expect(handleCommand("/trust", 5, d)!.text).toContain("trusted");
  expect(handleCommand("/trust off", 5, d)!.text).toContain("🔒");
  expect(trust.isTrusted("/home/neo/myproject")).toBe(false);
});

test("/trust can pre-trust an unopened absolute folder", () => {
  const folder = mkdtempSync(join(tmpdir(), "neo-trust-"));
  try {
    const trust = openTrustStore(":memory:");
    const d = { registry: createRegistry(), ledger: openLedger(":memory:"), trust, now: () => 1 };

    expect(handleCommand(`/trust ${folder} on`, 5, d)!.text).toContain("🔓");
    expect(trust.isTrusted(folder)).toBe(true);
    expect(handleCommand(`/trust ${folder}`, 5, d)!.text).toContain("trusted");
    expect(handleCommand(`/trust ${folder} off`, 5, d)!.text).toContain("🔒");
    expect(trust.isTrusted(folder)).toBe(false);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("/trust can pre-trust an unopened bare project name under /home", () => {
  const trust = openTrustStore(":memory:");
  const d = { registry: createRegistry(), ledger: openLedger(":memory:"), trust, now: () => 1 };

  expect(handleCommand("/trust neo on", 5, d)!.text).toContain("🔓");
  expect(trust.isTrusted("/home/neo")).toBe(true);
  expect(handleCommand("/trust neo", 5, d)!.text).toContain("/home/neo");
});

test("/trust with an explicit open session name uses that session folder", () => {
  const registry = createRegistry();
  registry.add(order({ folder: "/workspace/adminli", chatId: 5 }), 1);
  const trust = openTrustStore(":memory:");
  const d = { registry, ledger: openLedger(":memory:"), trust, now: () => 1 };

  expect(handleCommand("/trust adminli on", 5, d)!.text).toContain("/workspace/adminli");
  expect(trust.isTrusted("/workspace/adminli")).toBe(true);
});

test("/trust with an unknown explicit target returns a clear not-found message", () => {
  const out = handleCommand("/trust definitely-not-a-real-neo-project on", 5, deps())!.text;

  expect(out).toContain("Project or folder not found");
  expect(out).toContain("definitely-not-a-real-neo-project");
});

test("/status shows current activity, how long since it was seen, and queue depth for a WORKING session", () => {
  const registry = createRegistry();
  const o = order({ folder: "/p/gold", task: "build" });
  const s = registry.add(o, 0);
  registry.setStatus(s.id, "running");
  registry.noteActivity(s.id, "Bash: bun test", 100000 - 4 * 60_000);
  // A turn genuinely in flight — without this the session is idle between turns, and saying it is
  // "on Bash: bun test" would be the same lie the old renderer told.
  registry.attachControl(s.id, { followUp: () => {}, interrupt: async () => {}, queued: () => 2, active: () => true });
  const d = deps({ registry });
  const out = handleCommand("/status", 1, d)!;
  expect(out.text).toContain("working");
  expect(out.text).toContain("Bash: bun test");
  expect(out.text).toContain("last activity 4m ago");
  expect(out.text).toContain("2 queued");
});

test("/status shows ctx% for sessions with a persisted sdk session id", () => {
  const registry = createRegistry();
  const s = registry.add(order({ id: "cx", folder: "/p/gold", task: "t" }), 0);
  registry.setSdkSessionId(s.id, "sess-x");
  const d = deps({ registry });
  const out = handleCommand("/status", 1, { ...d, signals: () => ({ occupancy: 0.42, turns: 3, ageMs: 0, idleMs: 0 }) })!;
  expect(out.text).toContain("ctx 42%");
});

// 2026-07-23 review finding #4: /status's ctx% must be computed with the SAME windowTokensByModel
// override the keep/handoff/clear gates use — otherwise the displayed percentage can silently
// disagree with the gate's actual verdict.
test("/status threads cfg's windowTokensByModel into the signals call, same as the gates", () => {
  const registry = createRegistry();
  const s = registry.add(order({ id: "cx3", folder: "/p/gold", task: "t" }), 0);
  registry.setSdkSessionId(s.id, "sess-x");
  const d = deps({ registry });
  let seenOpts: { windowTokensByModel?: Record<string, number> } | undefined;
  const out = handleCommand("/status", 1, {
    ...d,
    windowTokensByModel: { "big-model": 1_000_000 },
    signals: (_folder, _id, opts) => {
      seenOpts = opts;
      return { occupancy: 0.42, turns: 3, ageMs: 0, idleMs: 0 };
    },
  })!;
  expect(out.text).toContain("ctx 42%");
  expect(seenOpts?.windowTokensByModel).toEqual({ "big-model": 1_000_000 });
});

test("/status and /list distinguish missing context from a measured zero", () => {
  const registry = createRegistry();
  const s = registry.add(order({ id: "cx2", folder: "/p/gold-no-transcript", task: "t" }), 0);
  registry.setSdkSessionId(s.id, "sess-does-not-exist");
  const d = deps({ registry });
  for (const command of ["/status", "/list"]) expect(handleCommand(command, 1, d)!.text).not.toContain("ctx 0%");
  recordSessionWindow(d.ledger, "sess-does-not-exist", "measured-model", 200_000);
  d.ledger.sessionFacts = () => ({ contextTokens: 0, model: "measured-model", apiCalls: 1, firstAt: 1, lastAt: 2 });
  for (const command of ["/status", "/list"]) expect(handleCommand(command, 1, d)!.text).toContain("ctx 0%");
});

test("/list reads the worker and journal once, using that session's own window", () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  const s = registry.add(order({ id: "one", folder: "/p/alpha" }), 0);
  registry.setSdkSessionId(s.id, "live-session");
  const model = "claude-opus-5-5";
  ledger.recordModelWindow(model, 1_000_000);
  recordSessionWindow(ledger, "live-session", model, 200_000);
  let samples = 0;
  registry.attachControl(s.id, { followUp: () => {}, interrupt: async () => {}, queued: () => 0, active: () => ++samples === 1 });
  let reads = 0;
  ledger.sessionFacts = id => {
    expect(id).toBe("live-session");
    reads++;
    return { contextTokens: 100_000, model, apiCalls: 1, firstAt: 1, lastAt: 2 };
  };
  const out = handleCommand("/list", 1, deps({ registry, ledger, now: () => 100 }))!;
  expect(out.text).toContain("ctx 50%");
  expect(samples).toBe(1);
  expect(reads).toBe(1);
});

// /list must speak the same vocabulary as `sessions` and dispatch: the DERIVED state, never the
// registry's lifetime `status` (which reads "running" for a session doing nothing at all).
test("/list reports the derived session state, not the registry lifecycle word", () => {
  const registry = createRegistry();
  const s = registry.add(order({ folder: "/p/alpha" }), 0);
  registry.attachControl(s.id, { followUp: () => {}, interrupt: async () => {}, queued: () => 0, active: () => false });
  registry.noteActivity(s.id, "waiting", 0);

  const out = handleCommand("/list", 1, deps({ registry, now: () => 10 * 60 * 60 * 1000 }))!.text;
  expect(out).toContain("idle");
  expect(out).toContain("nothing in flight");
  expect(out).not.toContain("running");
});

test("/list shows a working project's activity and its last-activity age", () => {
  const registry = createRegistry();
  const s = registry.add(order({ folder: "/p/alpha" }), 0);
  registry.attachControl(s.id, { followUp: () => {}, interrupt: async () => {}, queued: () => 0, active: () => true });
  registry.noteActivity(s.id, "Bash: bun test", 100_000);

  const out = handleCommand("/list", 1, deps({ registry, now: () => 110_000 }))!.text;
  expect(out).toContain("working");
  expect(out).toContain("Bash: bun test");
  expect(out).toContain("last activity 10s ago");
});

test("/list's icon follows the derived state — a wedged project is not a green dot", () => {
  const registry = createRegistry();
  const idle = registry.add(order({ folder: "/p/alpha" }), 0);
  registry.attachControl(idle.id, { followUp: () => {}, interrupt: async () => {}, queued: () => 0, active: () => false });
  const stuck = registry.add(order({ folder: "/p/beta" }), 0);
  registry.attachControl(stuck.id, { followUp: () => {}, interrupt: async () => {}, queued: () => 0, active: () => true });

  const out = handleCommand("/list", 1, deps({ registry, now: () => 30 * 60 * 1000 }))!.text;
  const alpha = out.split("\n").find((l) => l.includes("alpha"))!;
  const beta = out.split("\n").find((l) => l.includes("beta"))!;
  expect(alpha).not.toContain("🟢"); // idle between turns — free, not busy
  expect(beta).toContain("🔴"); // wedged — the only row worth acting on
});

function fakeUpdater(running = false) {
  const calls: unknown[] = [];
  return {
    calls,
    updater: {
      status: () => "STATUS",
      running: () => running,
      run: async (o: unknown) => (calls.push(["run", o]), "report"),
      rollback: async (id: string) => (calls.push(["rollback", id]), "rolled"),
    },
  };
}

test("/updates shows the updater status; unavailable without one", () => {
  const f = fakeUpdater();
  expect(handleCommand("/updates", 1, { ...deps(), updates: f.updater })!.text).toBe("STATUS");
  expect(handleCommand("/updates", 1, deps())!.text).toContain("unavailable");
});

test("/updates run starts a manual run; a run in progress is not doubled", () => {
  const f = fakeUpdater();
  expect(handleCommand("/updates run", 1, { ...deps(), updates: f.updater })!.text).toContain("started");
  expect(f.calls).toEqual([["run", { trigger: "manual" }]]);
  const busy = fakeUpdater(true);
  expect(handleCommand("/updates run", 1, { ...deps(), updates: busy.updater })!.text).toContain("in progress");
  expect(busy.calls).toEqual([]);
});

test("/updates apply <item> forces that one item; rollback <item> rolls it back; bad input shows usage", () => {
  const f = fakeUpdater();
  handleCommand("/updates apply codebase-memory-mcp", 1, { ...deps(), updates: f.updater });
  handleCommand("/updates rollback npm:@playwright/mcp", 1, { ...deps(), updates: f.updater });
  expect(f.calls).toEqual([
    ["run", { trigger: "manual", only: "codebase-memory-mcp", force: true }],
    ["rollback", "npm:@playwright/mcp"],
  ]);
  expect(handleCommand("/updates apply", 1, { ...deps(), updates: f.updater })!.text).toContain("Usage");
  expect(handleCommand("/updates nonsense x", 1, { ...deps(), updates: f.updater })!.text).toContain("Usage");
  expect(f.calls.length).toBe(2);
});

// ADR-0021: /status shows where each session sits against the sweet spot, and its last reset.
const BANDS = { sweetSpotPct: 0.4, checkpointPct: 0.6, emergencyPct: 0.9 };

test("/status names the context band outside the sweet spot, and nothing inside it", () => {
  const registry = createRegistry();
  const a = registry.add(order({ id: "b1", folder: "/p/gold", task: "t" }), 0);
  registry.setSdkSessionId(a.id, "sess-a");
  const d = deps({ registry });
  const at = (occupancy: number) => handleCommand("/status", 1, { ...d, contextPolicy: BANDS, signals: () => ({ occupancy, turns: 3, ageMs: 0, idleMs: 0 }) })!.text;
  expect(at(0.2)).toContain("ctx 20% ·");
  expect(at(0.52)).toContain("ctx 52% above");
  expect(at(0.65)).toContain("ctx 65% heavy");
  expect(at(0.93)).toContain("ctx 93% EMERGENCY");
});

test("/status shows the project's last context reset with its reason", () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  const a = registry.add(order({ id: "b2", folder: "/p/gold", task: "t" }), 0);
  registry.setSdkSessionId(a.id, "sess-b");
  ledger.recordContextEvent("/p/gold", "handoff", 0.52, 10_000 - 2 * 3_600_000, { reason: "above-sweet-spot", boundary: "settled" });
  const d = deps({ registry, ledger, now: () => 10_000 });
  const out = handleCommand("/status", 1, { ...d, contextPolicy: BANDS, signals: () => ({ occupancy: 0.1, turns: 3, ageMs: 0, idleMs: 0 }) })!.text;
  expect(out).toContain("↻ handoff 2h ago (above-sweet-spot)");
});

test("/gated shows the restart-gated list the engine computes; unavailable without it (P4, spec §8.4)", () => {
  expect(handleCommand("/gated", 1, { ...deps(), gated: () => "✓ running build = HEAD (abc1234 on master)" })!.text).toContain("running build = HEAD");
  expect(handleCommand("/gated", 1, deps())!.text).toContain("unavailable");
});

test("ADR-0054 D2: /list (and /status) starts with the deploy gap when finished work is not running", () => {
  const gap = { running: "4452b94", branch: "master", integration: "dev", commits: 87, days: 11, high: true, adrs: ["ADR-0053"] };
  const out = handleCommand("/status", 1, { ...deps(), deployGap: () => gap })!.text;
  expect(out.split("\n")[0]).toBe("⚠ running 4452b94 on master · dev +87 not running (oldest 11 days)");
  expect(handleCommand("/list", 1, { ...deps(), deployGap: () => undefined })!.text).not.toContain("not running");
});

// ADR-0057: side lanes show in their own group with their kind, after the main sessions.
test("/list groups side-lane sessions under 'Side lanes', with their kind", () => {
  const registry = createRegistry();
  registry.add(order({ id: "m", folder: "/proj/app", task: "build the feature" }));
  registry.add(order({ id: "s", folder: "/proj/app", task: "check docker" }), 2, { lane: { kind: "ops", projectFolder: "/proj/app", todoId: 9 } });
  const out = handleCommand("/list", 1, deps({ registry }))!.text;
  const [mainPart, sidePart] = out.split("Side lanes");
  expect(mainPart).toContain("app ·");
  expect(mainPart).not.toContain("app-side-ops");
  expect(sidePart).toContain("▷ side·ops");
  expect(sidePart).toContain("app-side-ops");
  expect(sidePart).toContain("#9");
});

// ADR-0058: /stop and /bg act on a project's running tool call; /list shows it.
test("/stop and /bg answer later with the tool-control result; /list shows the running call", async () => {
  const registry = createRegistry();
  const s = registry.add(order({ id: "m", folder: "/proj/app", task: "build" }));
  const calls: string[] = [];
  registry.attachControl(s.id, {
    followUp: () => {},
    interrupt: async () => {},
    tools: {
      provider: "claude",
      running: () => [{ toolUseId: "toolu_A", tool: "Bash", summary: "git push origin dev", since: 40_000 }],
      background: async (id: string) => (calls.push(`bg ${id}`), { ok: true }),
      stop: async (id: string) => (calls.push(`stop ${id}`), { ok: true, taskId: "bx" }),
    },
  } as never);
  const d = { ...deps({ registry }), toolControl: { ...DEFAULT_TOOL_CONTROL_CFG, killGraceMs: 1, noticeAfterMs: 1, dockerSocket: "/nonexistent.sock" } };
  const bg = handleCommand("/bg app", 1, d)!;
  expect((await bg.later!).text).toContain("Moved `git push origin dev` in app to the background");
  const stop = handleCommand("/stop app", 1, d)!;
  expect((await stop.later!).text).toContain("Stopped `git push origin dev` in app");
  expect(calls).toEqual(["bg toolu_A", "stop toolu_A"]);
  expect(handleCommand("/stop", 1, d)!.text).toContain("Usage: /stop <project>");
  expect(handleCommand("/list", 1, d)!.text).toContain("⏵ Bash 1m: git push origin dev");
});

// ── ADR-0067 plan task 14: /find, /remember, /forget over the task history ─────────────────────────
import type { HistoryHit, HistoryQuery, HistoryResult, RememberInput, TaskHistory } from "../src/engine/history/index";
import { numbersLtrText } from "../src/engine/bidi";
import { findReply, parseFindArgs, TELEGRAM_MAX } from "../src/engine/history/operator";

function hit(over: Partial<HistoryHit> = {}): HistoryHit {
  return { ref: "todo:884", kind: "todo", project: "gold", at: Date.UTC(2026, 9, 20), title: "bus seats not freeing up", snippet: "the \u0002seats\u0003 stay taken", todo: 884, commits: ["479236d"], archived: false, via: ["words"], provenance: { origin: "ledger", indexedAt: Date.UTC(2026, 9, 20), stale: [] }, ...over };
}
function fakeHistory(result: HistoryResult = { ok: true, mode: { meaning: "on" }, hits: [hit()] }) {
  const calls = { queries: [] as HistoryQuery[], saved: [] as RememberInput[] };
  const h: TaskHistory = {
    async search(q) {
      calls.queries.push(q);
      return result;
    },
    remember(e) {
      calls.saved.push(e);
      return e.text.length < 10 ? { ok: false, error: "too_short" } : { ok: true, ref: "mem:7", duplicate: false };
    },
    async indexTick() {
      return {} as never;
    },
    async forget() {
      return { ok: true, chunks: 2, points: 2, pendingPoints: 0 };
    },
    status: () => ({}) as never,
    close() {},
  };
  return { h, calls };
}
const histDeps = (h?: TaskHistory, publicUrl = "https://neo.example") => ({ ...deps({ cfg: { providers: { ownWork: "subscription", customerWork: "gemini" } } }), cfg: { providers: { ownWork: "subscription" as Provider, customerWork: "gemini" as Provider }, publicUrl }, ...(h ? { history: h } : {}) });

test("/find parses p:, k:, since: and until: and leaves the rest as the query", () => {
  expect(parseFindArgs("bus seats p:gold k:todo,plan since:2026-10-01 until:2026-10-31")).toEqual({ query: "bus seats", project: "gold", kinds: ["todo", "plan"], since: "2026-10-01", until: "2026-10-31" });
  expect(parseFindArgs("  #884  ")).toEqual({ query: "#884" });
});

test("/find with no words gives the usage; a bad filter is refused with its reason; no history says so", async () => {
  const { h, calls } = fakeHistory();
  expect(handleCommand("/find", 1, histDeps(h))!.text).toContain("Usage: /find");
  expect(handleCommand("/find p:gold", 1, histDeps(h))!.text).toContain("Usage: /find");
  expect(handleCommand("/find seats since:2026-13-01", 1, histDeps(h))!.text).toBe("Search refused: bad_date.");
  expect(handleCommand("/find seats k:bogus", 1, histDeps(h))!.text).toBe("Search refused: unknown_kind.");
  expect(calls.queries).toEqual([]);
  expect(handleCommand("/find seats", 1, histDeps())!.text).toContain("not available");
});

test("/find searches with the filters and findLimit, and answers later with the hits and the console link", async () => {
  const { h, calls } = fakeHistory();
  const r = handleCommand("/find bus seats p:gold k:todo since:2026-10-01", 1, histDeps(h))!;
  const text = (await r.later!).text;
  expect(calls.queries[0]).toEqual({ query: "bus seats", project: "gold", kinds: ["todo"], since: Date.UTC(2026, 9, 1), limit: 5 });
  expect(text).toContain("1. [todo] bus seats not freeing up · gold · 2026-10-20 · todo:884");
  expect(text).toContain("> the «seats» stay taken");
  expect(text).toContain("https://neo.example/#history=bus%20seats");
  expect(text).not.toContain("Meaning search is on"); // the mode line only when not on
});

test("the mode line comes first when meaning search is not on", () => {
  const r = findReply({ ok: true, mode: { meaning: "off", reason: "embedder_down" }, hits: [hit()] }, { query: "x", limit: 5 });
  expect(r.split("\n")[0]).toBe("Meaning search is off (embedder_down): these are word and id matches only.");
  expect(findReply({ ok: true, mode: { meaning: "on" }, hits: [] }, { query: "x", limit: 5 })).toBe("No past records match.");
  expect(findReply({ ok: false, error: "query_stopwords", hits: [], mode: { meaning: "skipped" } }, { query: "x", limit: 5 })).toBe("Search refused: query_stopwords.");
});

test("a reply is at most 4,096 characters: fewer hits, and the console link stays", () => {
  const long = Array.from({ length: 5 }, (_, i) => hit({ ref: `todo:${i}`, title: "t".repeat(200), snippet: "s".repeat(1500) }));
  const r = findReply({ ok: true, mode: { meaning: "on" }, hits: long }, { query: "q", limit: 5, consoleUrl: "https://neo.example/" });
  expect(r.length).toBeLessThanOrEqual(TELEGRAM_MAX);
  expect(r).toContain("1. [todo]");
  expect(r).not.toContain("5. [todo]");
  expect(r.endsWith("https://neo.example/#history=q")).toBe(true);
  // Even one hit that is too long is cut, never sent over the limit.
  const one = findReply({ ok: true, mode: { meaning: "on" }, hits: [hit({ snippet: "x".repeat(9000) })] }, { query: "q", limit: 5, consoleUrl: "https://n" });
  expect(one.length).toBeLessThanOrEqual(TELEGRAM_MAX);
  expect(one.endsWith("https://n/#history=q")).toBe(true);
});

test("numbers stay LTR in Arabic lines (Unicode isolates in plain text); English lines are left alone", () => {
  expect(numbersLtrText("حجز 1,250 دينار")).toBe("حجز ⁦1,250⁩ دينار");
  const r = findReply({ ok: true, mode: { meaning: "on" }, hits: [hit({ title: "المقاعد لا تتحرر", snippet: "رحلة 2026-10-20 رقم 884" })] }, { query: "x", limit: 5 });
  const [head, , snip] = r.split("\n");
  expect(head).toContain("⁦2026-10-20⁩");
  expect(snip).toContain("⁦2026-10-20⁩");
  expect(snip).toContain("⁦884⁩");
  expect(findReply({ ok: true, mode: { meaning: "on" }, hits: [hit()] }, { query: "x", limit: 5 })).not.toContain("⁦");
});

test("/remember saves for the operator (p: names the project) and refuses with the reason", () => {
  const { h, calls } = fakeHistory();
  expect(handleCommand("/remember gold fees live in config p:gold", 1, histDeps(h))!.text).toBe("Saved as mem:7.");
  expect(calls.saved[0]).toEqual({ text: "gold fees live in config", project: "gold", by: "operator", session: "telegram" });
  expect(handleCommand("/remember short", 1, histDeps(h))!.text).toBe("Not saved: too_short.");
  expect(handleCommand("/remember", 1, histDeps(h))!.text).toContain("Usage: /remember");
});

test("/forget shows the entry and offers the button; a worker line or an unknown ref is refused", async () => {
  const { h } = fakeHistory();
  const r = handleCommand("/forget todo:884 wrong project", 1, histDeps(h))!;
  const out = await r.later!;
  expect(out.text).toContain("1. [todo] bus seats not freeing up");
  expect(out.text).toContain("Reason: wrong project");
  expect(out.forget).toEqual({ ref: "todo:884", reason: "wrong project" });
  expect(handleCommand("/forget line:9", 1, histDeps(h))!.text).toContain("not stored in the history");
  expect(handleCommand("/forget hello", 1, histDeps(h))!.text).toContain("Usage: /forget");
  const none = await handleCommand("/forget todo:5", 1, histDeps(h))!.later!;
  expect(none.text).toBe("No history entry todo:5.");
  expect(none.forget).toBeUndefined();
});

test("/find, /remember and /forget are advertised in telegramCommands", () => {
  for (const c of ["find", "remember", "forget"]) expect(telegramCommands().some((x) => x.command === c)).toBe(true);
});

// ── WCCA W1 T24 (ADR-0085 §7.4, §6.9): /verify, /verify policy, the /usage verified lines ────────────
import { mkdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { applyAttentionAction } from "../src/engine/attention-actions";
import { DEFAULT_VERIFY_CFG } from "../src/engine/verify-cfg";
import { freezeAndReconcile } from "../src/engine/verify-hub";

function policyRepo(): { root: string; folder: string } {
  const root = mkdtempSync(join(tmpdir(), "neo-vcmd-"));
  const folder = join(root, "proj");
  mkdirSync(join(folder, ".neo"), { recursive: true });
  const g = (...a: string[]) => spawnSync("git", ["-C", folder, ...a], { encoding: "utf8" });
  g("init", "-q", "-b", "dev"); g("config", "user.email", "t@t"); g("config", "user.name", "t");
  writeFileSync(join(folder, ".neo/checks.json"), JSON.stringify({ version: 1, checks: [{ name: "unit", run: ["unit-test"] }, { name: "lint", run: ["lint-it"] }] }));
  g("add", "-A"); g("commit", "-qm", "policy");
  return { root, folder };
}
const vdeps = (root: string, over: Record<string, unknown> = {}) => ({
  ...deps(), cfg: { providers: { ownWork: "claude", customerWork: "gemini" }, workRoot: root, verify: DEFAULT_VERIFY_CFG } as never, ...over,
});

test("C.2 /verify <id> calls TodoQueue.reverify(id, operator) and answers later with its text", async () => {
  const calls: Array<[number, string]> = [];
  const todo = { reverify: async (id: number, by: string) => { calls.push([id, by]); return "re-verified #7: done."; } } as never;
  const r = handleCommand("/verify 7", 1, { ...deps(), todo })!;
  expect((await r.later)!.text).toBe("re-verified #7: done.");
  expect(calls).toEqual([[7, "operator"]]);
});

test("/verify: no args and a bad id print the usage; no todo queue says so", async () => {
  const todo = { reverify: async () => "x" } as never;
  expect(handleCommand("/verify", 1, { ...deps(), todo })!.text).toContain("/verify <todo id>");
  expect(handleCommand("/verify abc", 1, { ...deps(), todo })!.text).toContain("/verify <todo id>");
  expect(handleCommand("/verify 7", 1, deps())!.text).toContain("unavailable");
});

test("C.3 /verify policy <project> prints the resolved policy and accepted hash, raises the policy_changed item, and the accept tap makes the next freeze use it", async () => {
  const { root, folder } = policyRepo();
  const d = vdeps(root);
  const r = handleCommand("/verify policy proj", 1, d)!;
  expect(r.text).toContain("accepted: none");
  expect(r.text).toMatch(/resolved: \u2066[0-9a-f]{12}\u2069/);
  expect(r.text).toContain("unit");
  expect(r.text).toContain("lint");
  // Review finding 1: the operator sees the commands that will run, as LTR isolates.
  expect(r.text).toContain("\u2066unit-test\u2069");
  expect(r.text).toContain("\u2066lint-it\u2069");
  const item = d.ledger.attentionRows("proj", "verify").find((x) => x.kind === "policy_changed" && x.resolvedAt === undefined)!;
  expect(item).toBeDefined();
  expect(r.attention?.[0]).toMatchObject({ id: item.id, actions: ["accept", "snooze", "dismiss"] });
  // Run again: still one item (refreshed, not duplicated).
  handleCommand("/verify policy proj", 1, d);
  expect(d.ledger.attentionRows("proj", "verify").filter((x) => x.kind === "policy_changed" && x.resolvedAt === undefined)).toHaveLength(1);
  const tap = await applyAttentionAction({ ledger: d.ledger, snoozeMs: 1 }, item.id, "accept", 5);
  expect(tap.ok).toBe(true);
  const f = freezeAndReconcile({ ledger: d.ledger, cfg: DEFAULT_VERIFY_CFG, now: 6 }, folder, spawnSync("git", ["-C", folder, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim(), "proj");
  expect(f.kind).toBe("frozen");
  const again = handleCommand("/verify policy proj", 1, d)!;
  expect(again.text).toContain("up to date");
});

test("/verify policy: an unknown project, a missing name, and a folder with no policy", () => {
  const { root } = policyRepo();
  const d = vdeps(root);
  expect(handleCommand("/verify policy nope", 1, d)!.text).toContain('No project "nope"');
  expect(handleCommand("/verify policy", 1, d)!.text).toContain("/verify policy <project>");
  mkdirSync(join(root, "bare"));
  spawnSync("git", ["-C", join(root, "bare"), "init", "-q", "-b", "dev"]);
  expect(handleCommand("/verify policy bare", 1, d)!.text).toMatch(/no checks|cannot read|no \.neo/i);
});

test("1.12.3 /usage shows one verified line per project with verification on (last 7 days), numbers LTR-isolated", () => {
  const ledger = openLedger(":memory:");
  const now = 10 * 86_400_000;
  const mk = (id: string, folder: string, todo: number, verdict: string, n: number, created: number) => {
    ledger.recordOrder({ id, source: "neo", folder, task: "t", chatId: -2, createdAt: created });
    ledger.recordOutcome(id, "done", "s", created + 10);
    ledger.setOrderStart(id, { todoId: todo });
    ledger.setOrderEnd(id, { verdict: verdict as never, tokens: { input: n, output: n, cacheRead: 0, cacheCreation: 0 } });
  };
  mk("o1", "/home/gold", 1, "ready", 10, now - 1000);
  mk("o2", "/home/gold", 2, "unreported", 5, now - 2000);
  mk("o3", "/home/off", 3, "ready", 7, now - 1000);
  mk("o4", "/home/old", 4, "ready", 7, now - 9 * 86_400_000);
  const verify = { ...DEFAULT_VERIFY_CFG, mode: "enforce" as const, projects: { off: { mode: "off" as const, checkRetries: 0, stopHook: false } } };
  const out = handleCommand("/usage", 1, { ...deps({ ledger, now: () => now, usage: fakeUsage() }), cfg: { providers: { ownWork: "claude", customerWork: "gemini" }, verify } as never })!.text;
  expect(out).toContain("gold: verified ⁦1/2⁩");
  expect(out).toContain("⁦30⁩ tokens per solved"); // (2*10 + 2*5) tokens over 1 solved todo
  expect(out).not.toContain("off: verified");
  expect(out).not.toContain("\nold: verified");
});

test("/usage without verify config or without orders adds no verified section", () => {
  const out = handleCommand("/usage", 1, deps({ usage: fakeUsage() }))!.text;
  expect(out).not.toContain("verified");
});

// ── P1b T14 (ADR-0115 spec §6 1.6; S6.3, S6.4, S9.6): the scorecard in /usage and /verify score ───────────
/** Two verified orders of `<root>/gold` (ready, unreported) and one review finding fixed; `<root>/neo` has none. */
function scorecardWorld(now: number) {
  const root = mkdtempSync(join(tmpdir(), "neo-score-"));
  mkdirSync(join(root, "gold"));
  mkdirSync(join(root, "neo"));
  const gold = join(root, "gold");
  const ledger = openLedger(":memory:");
  const mk = (id: string, todo: number, verdict: string, at: number) => {
    ledger.recordOrder({ id, source: "neo", folder: gold, task: "t", chatId: -2, createdAt: at });
    ledger.recordOutcome(id, "done", "s", at + 10);
    ledger.setOrderStart(id, { todoId: todo, verifyMode: "observe" });
    ledger.setOrderEnd(id, { verdict: verdict as never, tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 } });
  };
  mk("o1", 1, "ready", now - 5000);
  mk("o2", 2, "unreported", now - 4000);
  const v = ledger.recordVerification({
    orderId: "o1", folder: gold, project: "gold", todoId: 1, trigger: "settle", workKind: "feature", required: ["review"],
    headSha: "h1", envId: "e1", result: "pass", reason: "ok", evidence: [], findings: [], startedAt: now - 3000, endedAt: now - 2900,
  });
  ledger.recordReviewFindings(v, [{ profile: "review", severity: "major", file: "a.ts", line: 3, text: "bug", norm: "bug", headSha: "h1" }], now - 2900);
  ledger.resolveFindings([{ id: ledger.openFindings({ orderId: "o1" })[0]!.id, status: "fixed", by: v, at: now - 2000 }]);
  return { root, gold, ledger };
}
const scoreCfg = (root: string, enabled: boolean, days = 7) =>
  ({ providers: { ownWork: "claude", customerWork: "gemini" }, workRoot: root, verify: { ...DEFAULT_VERIFY_CFG, mode: "observe" as const, scorecard: { enabled, days } } }) as never;

test("S6.3 /usage with scorecard.enabled adds one verdicts line under each verified line; off: unchanged", () => {
  const now = 10 * 86_400_000;
  const w = scorecardWorld(now);
  const run = (enabled: boolean) => handleCommand("/usage", 1, { ...deps({ ledger: w.ledger, now: () => now, usage: fakeUsage() }), cfg: scoreCfg(w.root, enabled) })!.text;
  const off = run(false);
  expect(off).toContain("gold: verified");
  expect(off).not.toContain("verdicts");
  const on = run(true).split("\n");
  const at = on.findIndex((l) => l.startsWith("gold: verified"));
  expect(on[at + 1]).toStartWith("  verdicts ready ⁦1⁩, unreported ⁦1⁩");
  expect(on.filter((l) => l.includes("verdicts"))).toHaveLength(1);
  // S9.6: the fix rate per profile is in the line.
  expect(on[at + 1]).toContain("fix review ⁦1/1⁩");
  // Without the scorecard the text is byte for byte the text with the knob off.
  expect(on.filter((l) => !l.includes("verdicts")).join("\n")).toBe(off);
});

test("S6.3 a scorecard window other than the verified window names its days", () => {
  const now = 10 * 86_400_000;
  const w = scorecardWorld(now);
  const out = handleCommand("/usage", 1, { ...deps({ ledger: w.ledger, now: () => now, usage: fakeUsage() }), cfg: scoreCfg(w.root, true, 14) })!.text;
  expect(out).toContain("  verdicts ready ⁦1⁩");
  expect(out).toContain("last ⁦14⁩ days");
});

test("S6.4 /verify score gold 14 prints the full card; no project prints every verified project; bad input → usage", () => {
  const now = 10 * 86_400_000;
  const w = scorecardWorld(now);
  // The card is an explicit read: it shows with the /usage knob off too.
  const d = { ...deps({ ledger: w.ledger, now: () => now }), cfg: scoreCfg(w.root, false) };
  const card = handleCommand("/verify score gold 14", 1, d)!.text;
  expect(card).toContain("scorecard of gold, last ⁦14⁩ days");
  expect(card).toContain("verdicts ready ⁦1⁩, unreported ⁦1⁩");
  expect(card).toContain("unreported ⁦1⁩");
  expect(card).toContain("fix review ⁦1/1⁩");
  expect(card.split("\n").length).toBeGreaterThan(3);
  expect(handleCommand("/verify score gold", 1, d)!.text).toContain("last ⁦7⁩ days");
  expect(handleCommand("/verify score neo", 1, d)!.text).toContain("no verified orders");
  const all = handleCommand("/verify score", 1, d)!.text;
  expect(all).toContain("scorecard of gold");
  expect(all).not.toContain("scorecard of neo");
  for (const bad of ["/verify score nope", "/verify score gold 0", "/verify score gold x", "/verify score gold 7 more"]) {
    expect(handleCommand(bad, 1, d)!.text).toContain("/verify score [project] [days]");
  }
});

// ── WCCA W2 T27 (ADR-0086 §8.1): /incidents and /incident ────────────────────────────────────────
function incidentFixture() {
  const d = deps();
  const mk = (project: string, fp: string, title: string, count: number, lastSeen: number) =>
    d.ledger.upsertIncidentFromSource({ project, folder: `/p/${project}`, source: "engine-faults", env: "dev", fingerprint: fp, title, count, firstSeen: 1000, lastSeen }, lastSeen).row;
  const a = mk("neo", "fp-a", "dispatch: cannot read HEAD", 14, 90_000);
  const b = mk("shop", "fp-b", "checkout total wrong", 3, 50_000);
  const gone = mk("neo", "fp-c", "old resolved", 1, 10_000);
  d.ledger.updateIncident(gone.id, { state: "resolved", resolvedAt: 20_000, resolvedBy: "operator" }, 20_000);
  return { d, a, b, gone };
}

test("T27 /incidents lists non-resolved incidents with LTR isolates, a linked todo and counts by state", () => {
  const { d, a, b, gone } = incidentFixture();
  const todo = d.ledger.addTodo({ project: "neo", folder: "/p/neo", brief: "fix it", workClass: "interactive", createdBy: "operator", incidentId: a.id }, 1000);
  const r = handleCommand("/incidents", 1, d)!;
  expect(r.text).toContain(`⁦#${a.id}⁩ open · neo · dispatch: cannot read HEAD · ⁦14×⁩ · last`);
  expect(r.text).toContain(`todo ⁦#${todo.id}⁩ ${todo.status}`);
  expect(r.text).toContain(`⁦#${b.id}⁩`);
  expect(r.text).not.toContain("old resolved");
  expect(r.text).toContain("open \u20662\u2069");
  expect(r.text).not.toContain(`#${gone.id} `);
  // newest activity first
  expect(r.text.indexOf("cannot read HEAD")).toBeLessThan(r.text.indexOf("checkout total wrong"));
});

test("T27 /incidents <project> filters; an unknown project and an empty list say so", () => {
  const { d } = incidentFixture();
  const r = handleCommand("/incidents shop", 1, d)!;
  expect(r.text).toContain("checkout total wrong");
  expect(r.text).not.toContain("cannot read HEAD");
  expect(handleCommand("/incidents nosuch", 1, d)!.text).toContain("No incidents");
  expect(handleCommand("/incidents", 1, deps())!.text).toContain("No incidents");
});

test("T27 /incident <id> shows every field, the linked todos, the cause line, the fix and the state events", () => {
  const { d, a } = incidentFixture();
  const todo = d.ledger.addTodo({ project: "neo", folder: "/p/neo", brief: "fix it", workClass: "interactive", createdBy: "operator", incidentId: a.id }, 1000);
  const cause = d.ledger.recordCause({
    orderId: "o1", todoId: todo.id, project: "neo", folder: "/p/neo", kind: "suspected", file: "src/a.ts", line: 41,
    body: { status: "suspected", file: "src/a.ts", line: 41, condition: "head unreadable", firstWrongState: "x", whyUpstream: "y", observations: [{ kind: "log", ref: "r", excerpt: "e" }], distinguishingExperiment: "z", rejected: [] },
  }, 2000);
  d.ledger.updateIncident(a.id, { state: "fix_verified", causeId: cause.id, fixSha: "abcdef1234567", fixOrderId: "o1", testPath: "tests/a.test.ts", fixVerifiedAt: 3000 }, 3000);
  d.ledger.recordEvent("incident_state", { at: 3000, data: { id: a.id, from: "open", to: "fix_verified", why: "a linked order is ready" } });
  d.ledger.recordEvent("incident_state", { at: 3100, data: { id: a.id + 99, from: "open", to: "deployed", why: "other" } });
  const t = handleCommand(`/incident ${a.id}`, 1, d)!.text;
  expect(t).toContain(`incident ⁦#${a.id}⁩ fix_verified`);
  expect(t).toContain("dispatch: cannot read HEAD");
  expect(t).toContain(`⁦${a.fingerprint}⁩`);
  expect(t).toContain("⁦abcdef1234567⁩");
  expect(t).toContain("⁦tests/a.test.ts⁩");
  expect(t).toContain(`⁦#${todo.id}⁩`);
  expect(t).toContain("suspected #1");
  expect(t).toContain("src/a.ts:41");
  expect(t).toContain("open → fix_verified");
  expect(t).not.toContain("other");
});

test("T27 /incident: a bad or unknown id says so", () => {
  const { d } = incidentFixture();
  expect(handleCommand("/incident", 1, d)!.text).toContain("Usage: /incident <id>");
  expect(handleCommand("/incident abc", 1, d)!.text).toContain("Usage: /incident <id>");
  expect(handleCommand("/incident 999", 1, d)!.text).toContain("No incident \u2066#999\u2069");
});

test("T27 /incidents and /incident are refused for a non-admin", () => {
  const { d, a } = incidentFixture();
  const refused = { ...d, isAdmin: () => false };
  expect(handleCommand("/incidents", 7, refused)!.text).toContain("Admin only");
  expect(handleCommand(`/incident ${a.id}`, 7, refused)!.text).toContain("Admin only");
  const allowed = { ...d, isAdmin: (c: number) => c === 7 };
  expect(handleCommand("/incidents", 7, allowed)!.text).toContain("cannot read HEAD");
});

// ── WCCA W3 T20 (ADR-0097, spec 10.1; S.1, M.1): /pr, /attention <project> deps, /usage PR lines ─────
import { DEFAULT_PR_CFG } from "../src/engine/pr-cfg";

function prRig(extra: Record<string, unknown> = {}) {
  const ledger = openLedger(":memory:");
  const link = (project: string, n: number, over: Record<string, unknown> = {}) =>
    ledger.upsertPrLink({ repo: `o/${project}`, number: n, project, folder: `/home/${project}`, origin: "agent", title: `T${n}`, url: `https://x/${n}`, headBranch: `b${n}`, baseBranch: "main", ...over } as never, 1);
  const d = { ...deps({ ledger }), isAdmin: (c: number) => c === 1, ...extra };
  const run = async (text: string, chat = 1) => {
    const r = handleCommand(text, chat, d as never)!;
    return r.later ? await r.later : r;
  };
  return { ledger, link, d, run };
}

test("S.1: /pr lists open and paused links by project with rounds and the last event; /pr <project> adds dependency groups and the card", async () => {
  const r = prRig();
  const a = r.link("mirshad", 12);
  r.ledger.updatePrLink(a.id, { rounds: 2 }, 5);
  r.ledger.insertPrEvents(a.id, [{ key: "ci:abc1234:1", kind: "ci", headSha: "abc1234", state: "new" }, { key: "ci:abc1234:2", kind: "ci", headSha: "abc1234", state: "new" }], 7);
  const b = r.link("mirshad", 13);
  r.ledger.updatePrLink(b.id, { state: "paused", pausedReason: "max_rounds" }, 8);
  const gone = r.link("shop", 4);
  r.ledger.updatePrLink(gone.id, { state: "merged", mergedAt: 9 }, 9);
  const raw = (await r.run("/pr")).text;
  expect(raw).toContain("\u2066mirshad#12\u2069"); // a PR number is an LTR isolate
  const all = raw.replace(/[\u2066\u2069]/g, "");
  expect(all).toContain("mirshad#12");
  expect(all).toContain("open · 2 rounds · last: 2 failed checks (abc1234)");
  expect(all).toContain("mirshad#13");
  expect(all).toContain("paused");
  expect(all).not.toContain("shop#4");
  r.ledger.insertAttention({ project: "mirshad", folder: "/home/mirshad", source: "github", kind: "pr_open", key: "31", title: "PR #31", severity: "low", facts: { pr: 31, bot: 1, base: "main", grouped: 1, jump: "major", ci: "failure" } }, 1);
  const one = (await r.run("/pr mirshad")).text;
  expect(one).toContain("mirshad#12");
  expect(one).toMatch(/dependency updates.*1/s);
  expect((await r.run("/pr nothere")).text).toContain("No PR links");
});

test("S.1: /pr pause, resume and forget change the link and answer plainly; refusals say why", async () => {
  const r = prRig();
  const a = r.link("mirshad", 12);
  expect((await r.run("/pr pause mirshad 12")).text).toContain("paused");
  expect(r.ledger.prLinkById(a.id)).toMatchObject({ state: "paused", pausedReason: "operator" });
  expect((await r.run("/pr pause mirshad 12")).text).toMatch(/already paused/);
  r.ledger.updatePrLink(a.id, { rounds: 4 }, 3);
  expect((await r.run("/pr resume mirshad 12")).text).toContain("resumed");
  expect(r.ledger.prLinkById(a.id)?.roundsBase).toBe(4); // the round budget restarts (final review 11)
  expect(r.ledger.prLinkById(a.id)).toMatchObject({ state: "open" });
  expect(r.ledger.prLinkById(a.id)?.pausedReason).toBeUndefined();
  expect((await r.run("/pr resume mirshad 12")).text).toMatch(/not paused/);
  expect((await r.run("/pr forget mirshad 12")).text).toContain("forgotten");
  expect(r.ledger.prLinkById(a.id)?.state).toBe("forgotten");
  expect((await r.run("/pr pause mirshad 99")).text).toMatch(/no PR link/i);
  expect((await r.run("/pr pause mirshad x")).text).toMatch(/usage/i);
});

test("S.1: /pr adopt goes through adoptPr; a refusal gives the reason", async () => {
  const gh = async (_f: string, a: string[]) =>
    a[0] === "repo"
      ? { ok: true, out: JSON.stringify({ nameWithOwner: "o/mirshad" }), err: "" }
      : { ok: true, out: JSON.stringify({ number: 5, title: "Fix", url: "u", headRefName: "fix", baseRefName: "main", headRefOid: "abc", isDraft: false, isCrossRepository: false, author: { login: "neo", is_bot: false }, labels: [], statusCheckRollup: [] }), err: "" };
  const make = (links: boolean) => ({
    cfg: () => ({ ...DEFAULT_PR_CFG, links: { ...DEFAULT_PR_CFG.links, enabled: links } }), now: () => 50, notice: async () => false, read: { gh, git: async () => ({ ok: false, out: "", err: "" }) },
  });
  const ledger = openLedger(":memory:");
  const folderOf = () => "/home/mirshad";
  const mk = (links: boolean) => prRig({ ledger, prLinks: () => ({ ...make(links), ledger }), projectFolder: folderOf });
  const on = mk(true);
  expect((await on.run("/pr adopt mirshad 5")).text).toContain("watching");
  expect(ledger.prLinkByPr("o/mirshad", 5)).toMatchObject({ origin: "adopted" });
  const off = mk(false);
  expect((await off.run("/pr adopt mirshad 6")).text).toContain("links");
});

test("S.1: every /pr form is refused to a non-admin caller", async () => {
  const r = prRig();
  r.link("mirshad", 12);
  for (const t of ["/pr", "/pr mirshad", "/pr pause mirshad 12", "/pr adopt mirshad 12"]) expect((await r.run(t, 2)).text).toMatch(/admin only/i);
  expect(r.ledger.prLinkByPr("o/mirshad", 12)?.state).toBe("open");
});

test("D.2: /attention <project> deps lists the grouped dependency PRs the plain list leaves out", async () => {
  const r = prRig();
  r.ledger.insertAttention({ project: "shop", folder: "/home/shop", source: "github", kind: "pr_open", key: "31", title: "PR #31: bump x from 1.0.0 to 2.0.0", severity: "low", facts: { pr: 31, bot: 1, base: "main", grouped: 1, dep: "x", from: "1.0.0", to: "2.0.0", jump: "major", ci: "success", prTitle: "bump x" } }, 1);
  expect((await r.run("/attention shop")).text).toContain("nothing needs attention");
  const t = (await r.run("/attention shop deps")).text;
  expect(t).toContain("31");
  expect(t).toContain("1.0.0");
  expect(t).toContain("2.0.0");
  expect(t).toContain("major");
});

test("M.1: /usage shows the PR metrics when there is a merged agent PR", async () => {
  const r = prRig({ usage: fakeUsage() });
  const a = r.link("mirshad", 12);
  r.ledger.updatePrLink(a.id, { state: "merged", mergedAt: 90_000 }, 90_000);
  const text = (await r.run("/usage")).text;
  expect(text).toContain("pull requests");
  expect(text).toMatch(/merged agent PRs per week/);
});

// ── WCCA W4 T23 (spec 11.1): /usage spend lines ─────────────────────────────────────────────────────
const isoNum = (s: string): string => `⁦${s}⁩`;
const winOf = (over: Record<string, unknown> = {}) => ({
  total: 41_200_000, entries: 9, byClass: { interactive: 15_244_000, background: 25_956_000 },
  bySource: { dispatch: 21_424_000, project: 12_772_000, loop: 2_884_000 },
  cacheRead: 920, inputSide: 1000, freshStarts: 40, freshCacheRead: 580, freshInputSide: 1000, ...over,
});
function fakeBook(by: { seven?: any; five?: any; span?: any }) {
  return {
    inLimitWindow: (type: string) => (type === "seven_day" ? by.seven : by.five) ?? winOf({ entries: 0 }),
    window: () => by.span ?? winOf(),
  } as any;
}
const futureSec = 100 + 3600; // deps().now is 100000 ms

test("U.1 /usage shows the spend, cache, guard and since lines as LTR isolates, from the book and the persisted limits", () => {
  const usage = fakeUsage({ rateLimits: [{ status: "allowed", rateLimitType: "seven_day", resetsAt: futureSec, utilization: 0.33 }] });
  const ledger = openLedger(":memory:");
  const d = { ...deps({ usage, ledger }), spendBook: fakeBook({ seven: winOf(), five: winOf({ total: 3_100_000, byClass: { interactive: 930_000, background: 2_170_000 }, bySource: { dispatch: 3_100_000 }, lastFiveHours: true }) }), spendSince: Date.UTC(2026, 10, 7), cfg: { providers: { ownWork: "claude", customerWork: "gemini" }, spend: { windowGuard: "observe" } } as never };
  const out = handleCommand("/usage", 1, d)!.text;
  expect(out).toContain(`This 7-day window: ${isoNum("41.2M")} tokens · background ${isoNum("63%")} · interactive ${isoNum("37%")}`);
  expect(out).toContain(`dispatch ${isoNum("52%")} · project ${isoNum("31%")} · loop ${isoNum("7%")}`);
  expect(out).toContain(`The last 5 hours (no 5-hour sample yet): ${isoNum("3.1M")} tokens`);
  expect(out).toContain(`cache: ${isoNum("92%")} of input read from cache · fresh starts ${isoNum("58%")} from cache (${isoNum("40")} starts, ${isoNum("7")} days)`);
  expect(out).toContain(`window guard: observe — would have held ${isoNum("0")} times in ${isoNum("7")} days`);
  expect(out).toContain(`measured on this host (Claude Code transcripts, each response once): hourly`);
  expect(out).toContain(`spend counted once per result since ${isoNum("2026-11-07")} (ADR-0090)`);
});

test("U.1 /usage splits the fresh starts per carrier and uses cfg.spend.viewDays", () => {
  const usage = fakeUsage({ rateLimits: [{ status: "allowed", rateLimitType: "seven_day", resetsAt: futureSec }] });
  const book = { ...fakeBook({ seven: winOf() }), freshByCarrier: () => [{ carrier: "system", source: "dispatch", starts: 3, cacheRead: 90, inputSide: 100 }] };
  const d = { ...deps({ usage, ledger: openLedger(":memory:") }), spendBook: book, cfg: { providers: { ownWork: "claude", customerWork: "gemini" }, spend: { windowGuard: "off", viewDays: 3 } } as never };
  const out = handleCommand("/usage", 1, d)!.text;
  expect(out).toContain(`fresh starts by carrier: system ${isoNum("90%")} (${isoNum("3")})`);
  expect(out).toContain(`${isoNum("3")} days)`);
});

test("U.1 /usage leaves out lines with no data and falls back to today's output with no book", () => {
  const usage = fakeUsage();
  const plain = handleCommand("/usage", 1, deps({ usage }))!.text;
  expect(plain).not.toContain("Neo in");
  expect(plain).toContain("measured: hourly");
  const empty = handleCommand("/usage", 1, { ...deps({ usage }), spendBook: fakeBook({ span: winOf({ entries: 0, inputSide: 0 }) }) })!.text;
  expect(empty).toBe(plain);
  const broken = handleCommand("/usage", 1, { ...deps({ usage }), spendBook: { window: () => { throw new Error("x"); }, inLimitWindow: () => { throw new Error("x"); } } as never })!.text;
  expect(broken).toBe(plain);
});

// --- Stop controls (ADR-0167): every stop is recorded before the run is cut ---

function stopFixture() {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  const o = order({ id: "ord-1", folder: "/p/alpha", chatId: 1 });
  ledger.recordOrder(o);
  const s = registry.add(o, 1);
  const todo = ledger.addTodo({ project: "alpha", folder: "/p/alpha", brief: "b", workClass: "interactive", createdBy: "company" });
  ledger.updateTodo(todo.id, { status: "running", orderId: o.id });
  const got: unknown[] = [];
  registry.attachControl(s.id, { followUp: () => {}, interrupt: async (stop) => void got.push(stop) });
  return { registry, ledger, s, todo, got, d: deps({ registry, ledger }), events: () => ledger.listEvents({ kind: "run_stop_requested" }) };
}

test("/kill, a Telegram tap and a console tap each record their surface and the todo", () => {
  const paths = [
    ["command", (f: ReturnType<typeof stopFixture>) => handleCommand(`/kill ${f.s.name}`, 1, f.d)],
    ["telegram", (f: ReturnType<typeof stopFixture>) => killProject(f.s.id, 1, f.d, { surface: "telegram" })],
    ["web", (f: ReturnType<typeof stopFixture>) => killProject(f.s.id, 1, f.d, { surface: "web", target: `${f.s.id}:ord-1` })],
  ] as const;
  for (const [surface, stop] of paths) {
    const f = stopFixture();
    stop(f);
    expect(f.events().map((e) => e.data)).toEqual([{ by: "operator", surface, code: "operator_stop", todo: f.todo.id }]);
    expect(f.got).toMatchObject([{ code: "operator_stop", by: { kind: "operator", surface }, todoId: f.todo.id }]);
    expect(f.registry.get(f.s.id)).toBeUndefined();
  }
});

test("a stop of a run that is still starting reaches its control", () => {
  const registry = createRegistry();
  const s = registry.add(order({ folder: "/p/alpha" }), 1);
  registry.setStatus(s.id, "running");
  killProject(s.id, 1, deps({ registry }), { surface: "telegram" });
  const got: unknown[] = [];
  registry.attachControl(s.id, { followUp: () => {}, interrupt: async (stop) => void got.push(stop) });
  expect(got).toMatchObject([{ code: "operator_stop" }]);
});

test("a console stop with a changed or absent target stops nothing", () => {
  for (const target of [undefined, "other:ord-1"]) {
    const f = stopFixture();
    const res = killProject(f.s.id, 1, f.d, { surface: "web", target });
    expect(res.code).toBe("target_changed");
    expect(f.got).toEqual([]);
    expect(f.events()).toEqual([]);
    expect(f.registry.get(f.s.id)).toBeDefined();
  }
  // A new run in the same session is a new target; a session that is gone is too.
  const f = stopFixture();
  f.registry.get(f.s.id)!.currentRun = { orderId: "ord-2" } as never;
  expect(killProject(f.s.id, 1, f.d, { surface: "web", target: `${f.s.id}:ord-1` }).code).toBe("target_changed");
  expect(killProject("gone", 1, f.d, { surface: "web", target: "gone:ord-1" }).code).toBe("target_changed");
  expect(f.got).toEqual([]);
});

test("a console stop of the company is still refused", () => {
  const registry = createRegistry();
  const s = registry.add(order({ id: "company", folder: "/home/neo/agent" }), 0);
  registry.setDefault(s.id);
  const res = killProject(s.id, 1, deps({ registry }), { surface: "web", target: `${s.id}:company` });
  expect(res.text).toContain("always-on");
  expect(res.code).toBeUndefined();
  expect(registry.get(s.id)).toBeDefined();
});

test("/recent shows a stopped order as stopped by you", () => {
  const ledger = openLedger(":memory:");
  ledger.recordOrder(order({ id: "s1", folder: "/p/alpha", task: "build" }));
  ledger.recordOutcome("s1", "stopped", "stopped by you from the console at 17:34 UTC");
  const text = handleCommand("/recent", 1, deps({ ledger }))!.text;
  expect(text).toBe('⊘ /p/alpha — "build" (stopped by you)');
});
