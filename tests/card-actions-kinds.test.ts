// The one action path (ADR-0102, Task 4): plans, attention items, tool calls and inbox items through `apply`.
// Real in-memory ledger, registry, desk and inbox; fakes only for the gateway fetch, the todo queue and the worker.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { attentionStamp, createCardActions, inboxStamp, planStamp, type CardActor, type CardActions } from "../src/engine/card-actions";
import { createCardInbox } from "../src/engine/card-inbox";
import { resultLine, resultText, translator } from "../src/engine/card-text";
import { createEscalationDesk } from "../src/engine/escalation";
import { openLedger, type PlanDraft } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { openInbox } from "../src/engine/inbox";
import { WEB_CHAT } from "../src/engine/chats";
import { exactPlanHash, planDepsFrom, recordPlanReview, reviewHash, PLAN_LABELS } from "../src/engine/plans";
import { attentionDepsFrom } from "../src/engine/attention-actions";
import { DEFAULT_TOOL_CONTROL_CFG } from "../src/engine/tool-control";
import { reconcile } from "../src/engine/attention";
import { loadConfig } from "../src/config";
import { registerDefaultProject } from "../src/engine/default-project";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import type { Order } from "../src/types";
import type { RunResult } from "../src/engine/session-runner";
import type { TodoQueue } from "../src/engine/todo-queue";
import EN from "../src/frontends/web/locales/en/console.json";

const telegram: CardActor = { surface: "telegram", operatorId: 7, chatId: 42, channelMsgId: 900 };
const web: CardActor = { surface: "web", operatorId: 7 };
const tEn = translator(EN);
const tick = () => new Promise((r) => setTimeout(r, 5));

function fixture(o: { held?: boolean; todo?: TodoQueue; gateway?: boolean; ownWork?: "subscription" | "codex" } = {}) {
  const folder = mkdtempSync(join(tmpdir(), "neo-cards4-"));
  const ledger = openLedger(":memory:");
  const registry = createRegistry();
  const desk = createEscalationDesk({ ledger, consoleLive: () => true, announce: () => {} });
  const cfg = { ...loadConfig(folder) };
  if (o.ownWork) cfg.providers = { ...cfg.providers, ownWork: o.ownWork };
  const resumes: Array<{ via: string; brief: string; chatId: number }> = [];
  const said: string[] = [];
  const fetched: string[] = [];
  registerDefaultProject(registry, ledger, undefined, () => 1);
  const meter = createMeter({ windowBudgetUsd: 100, reservePct: 0.2 });
  const trust = openTrustStore(":memory:");
  const inbox = openInbox(":memory:");
  const drafts: string[] = [];
  const cardInbox = createCardInbox({
    inbox,
    briefDeps: () => ({
      cfg, ledger, registry, meter, trust, reply: () => {}, askApproval: async () => "deny",
      run: async (order: Order) => (drafts.push(order.task), await new Promise((r) => setTimeout(r, 20)), { ok: true, sessionId: "co-1", summary: "Dear customer, thanks.", costUsd: 0 } as RunResult),
    }),
    ...(o.gateway ? { gateway: { url: "http://gw.test/send", secret: "dev-gateway" } } : {}),
    fetch: (async (url: string | URL) => (fetched.push(String(url)), new Response("{}", { status: 200 }))) as unknown as typeof fetch,
    patience: { approvalRemindMs: 0, approvalTimeoutMs: 0 },
    say: (t) => void said.push(t),
    operatorChat: () => 42,
  });
  const planCfg = () => ({ ...planDepsFrom({ ledger, registry, ...(o.todo ? { todo: o.todo } : {}) }, undefined), git: () => undefined });
  const toolCalls: string[] = [];
  const cards: CardActions = createCardActions({
    ledger, registry, desk, answers: { worker: "subscription" }, now: () => 10_000,
    plans: planCfg,
    attention: () => attentionDepsFrom({ ledger, registry, cfg: { ...cfg, engineTimeouts: { ...cfg.engineTimeouts!, worktreeRemoveMs: 1234 } } }),
    tools: () => ({ registry, ledger, cfg: DEFAULT_TOOL_CONTROL_CFG, proc: { list: () => [], environ: () => undefined, cmdline: () => undefined, ppid: () => undefined, cwd: () => undefined }, docker: { get: async () => undefined }, sleep: async () => {} }),
    inbox: cardInbox,
  });
  cards.registerResumer({ surface: "telegram", owns: (c) => c !== WEB_CHAT, run: async (brief, chatId) => void resumes.push({ via: "telegram", brief, chatId }) });
  cards.registerResumer({ surface: "web", owns: (c) => c === WEB_CHAT, run: async (brief, chatId) => void resumes.push({ via: "web", brief, chatId }) });
  const ownerOrderId = o.held ? "o-writer" : undefined;
  if (ownerOrderId) {
    const s = registry.add({ id: ownerOrderId, source: "neo", folder, task: "write the plan", chatId: 42, createdAt: 0 }, 0);
    registry.attachControl(s.id, { followUp: () => {}, interrupt: async () => {}, held: () => "plans/a.md" });
    registry.setStatus(s.id, "running");
  }
  /** A sent plan with its open review decision. */
  const plan = (over: Partial<Pick<PlanDraft, "folder" | "path" | "gate" | "status" | "version">> = {}, content = "# A") => {
    const { folder: planFolder = folder, path = "plans/a.md" } = over;
    mkdirSync(join(planFolder, path, ".."), { recursive: true });
    writeFileSync(join(planFolder, path), content);
    const decisionId = ledger.openDecision({
      kind: "decision", project: "gold", folder: planFolder, orderId: ownerOrderId, chatId: 42,
      question: `Plan waiting for your approval: ${path} — A`, options: ["Approve & build", "Changes", "Drop"],
    });
    const sent = ledger.upsertPlan({
      project: "gold", folder: planFolder, path, title: "A", sha256: reviewHash(content), exactSha256: exactPlanHash(content),
      source: "neo", status: "sent", stepsTotal: 0, stepsDone: 0, version: 1, gate: "approval",
      cardChatId: -100, cardMessageId: 9, ...(ownerOrderId ? { heldAt: 1, orderId: ownerOrderId } : {}), ...over, decisionId,
    });
    recordPlanReview(ledger, sent, content);
    return sent;
  };
  return { ledger, registry, desk, cards, resumes, said, fetched, inbox, drafts, cfg, plan, toolCalls };
}

type Fx = ReturnType<typeof fixture>;
const item = { project: "gold", folder: "/home/gold", source: "engine" as const, kind: "queue_paused", key: "/home/gold", title: "todo queue paused 7h", severity: "normal" as const };

describe("plans", () => {
  test("Approve & build in the console resumes the held worker once; a Telegram Drop with stamp 'awaiting' is already, naming Approve & build and the console", async () => {
    const f = fixture({ held: true });
    const p = f.plan();
    const a = await f.cards.apply({ kind: "plan", id: p.id, version: 1, action: "approve", stamp: "awaiting" }, web);
    expect(a).toMatchObject({ ok: true, outcome: "applied", code: "done" });
    await tick();
    expect(f.resumes).toHaveLength(1);
    expect(f.ledger.planById(p.id)!.status).toBe("executing");
    expect(f.ledger.decisionById(p.decisionId!)).toMatchObject({ status: "answered", answeredVia: "web" });
    const b = await f.cards.apply({ kind: "plan", id: p.id, version: 1, action: "drop", stamp: "awaiting" }, telegram);
    expect(b).toMatchObject({ ok: false, outcome: "already", code: "already" });
    const line = resultText(b, tEn);
    expect(line).toContain("Approve & build");
    expect(line).toContain("the console");
    expect(f.ledger.planById(p.id)!.status).toBe("executing");
    expect(f.resumes).toHaveLength(1);
  });

  test("Changes with a text answers the review decision and resumes the writer; Approve & build on that card is then already, with the change request", async () => {
    const f = fixture({ held: true });
    const p = f.plan();
    const c = await f.cards.apply({ kind: "plan", id: p.id, version: 1, action: "changes", text: "split step 2" }, telegram);
    expect(c).toMatchObject({ ok: true, outcome: "applied", code: "resuming" });
    await tick();
    expect(f.resumes).toHaveLength(1);
    expect(f.resumes[0]!.brief).toContain("split step 2");
    const b = await f.cards.apply({ kind: "plan", id: p.id, version: 1, action: "approve" }, web);
    expect(b).toMatchObject({ outcome: "already" });
    expect(b.answer?.text).toBe("split step 2");
    expect(f.ledger.planById(p.id)!.status).toBe("sent");
  });

  test("Changes without a text is invalid; on a plan that is not awaiting it is refused", async () => {
    const f = fixture();
    const p = f.plan();
    expect(await f.cards.apply({ kind: "plan", id: p.id, version: 1, action: "changes" }, web)).toMatchObject({ outcome: "invalid" });
    f.ledger.upsertPlan({ ...f.ledger.planById(p.id)!, status: "executing" });
    expect(await f.cards.apply({ kind: "plan", id: p.id, version: 1, action: "changes", text: "x" }, web)).toMatchObject({ outcome: "refused" });
  });

  test("a text reply to a plan card's decision runs that plan's Changes", async () => {
    const f = fixture({ held: true });
    const p = f.plan();
    const r = await f.cards.apply({ kind: "decision", id: p.decisionId!, answer: { text: "use sqlite" } }, telegram);
    expect(r).toMatchObject({ ok: true, code: "resuming" });
    expect(f.ledger.decisionById(p.decisionId!)).toMatchObject({ status: "answered", answer: "use sqlite", answeredVia: "telegram" });
    expect((await f.cards.apply({ kind: "decision", id: p.decisionId!, answer: { option: 0 } }, web)).outcome).toBe("already");
  });

  test("Stop and Done work from both surfaces; a card of an older version is changed and names the newest", async () => {
    const f = fixture();
    const info = f.plan({ gate: "info" });
    expect(await f.cards.apply({ kind: "plan", id: info.id, version: 1, action: "stop" }, telegram)).toMatchObject({ ok: true });
    expect(f.ledger.planById(info.id)!.status).toBe("abandoned");
    const building = f.plan({ path: "plans/b.md", status: "executing" });
    expect(await f.cards.apply({ kind: "plan", id: building.id, version: 1, action: "done" }, web)).toMatchObject({ ok: true });
    expect(f.ledger.planById(building.id)!.status).toBe("done");
    const old = f.plan({ path: "plans/c.md", version: 2 });
    const r = await f.cards.apply({ kind: "plan", id: old.id, version: 1, action: "approve" }, web);
    expect(r).toMatchObject({ outcome: "changed", code: "changed" });
    expect(r.detail).toContain("newest is v2");
  });

  test("the offers Run anyway and Run after it pass through", async () => {
    const dir = mkdtempSync(join(tmpdir(), "neo-cards4-plan-"));
    const text = "# A\n- [x] one\n- [x] two\n";
    const todo = { launcher: () => ({ deps: {}, replyChat: 1 }), submit: async () => "queued" } as unknown as TodoQueue;
    const f = fixture({ todo });
    const p = f.plan({ folder: dir }, text);
    const r = await f.cards.apply({ kind: "plan", id: p.id, version: 1, action: "execute" }, web);
    expect(r).toMatchObject({ ok: false, outcome: "refused", offer: "anyway" });
    const busy = f.plan({ folder: dir, path: "plans/b.md" }, "# B\n- [ ] one\n");
    f.ledger.addTodo({
      folder: dir, project: busy.project, planId: busy.id, brief: `Build ${busy.path}`,
      workClass: "interactive", createdBy: "operator",
    });
    const blocked = await f.cards.apply({ kind: "plan", id: busy.id, version: busy.version, action: "execute" }, web);
    expect(blocked).toMatchObject({ ok: false, outcome: "refused", offer: "after" });
  });

  test("the stamp helpers and an unknown plan", async () => {
    const f = fixture();
    expect(planStamp({ status: "sent", gate: "approval" })).toBe("awaiting");
    expect(planStamp({ status: "executing", gate: "approval" })).toBe("building");
    expect(await f.cards.apply({ kind: "plan", id: 999, version: 1, action: "drop" }, web)).toMatchObject({ outcome: "gone" });
    expect(await f.cards.apply({ kind: "plan", id: 1, version: 1, action: "nope" as never }, web)).toMatchObject({ outcome: "invalid" });
    expect(PLAN_LABELS.approve).toBe("Approve & build");
  });
});

describe("attention items", () => {
  test("the one deps builder: an item answers the same from both surfaces, the worktree timeout included", async () => {
    const f = fixture();
    reconcile(f.ledger, "engine", "gold", [item, { ...item, key: "/home/gold2", title: "second" }], 100);
    const a = await f.cards.apply({ kind: "attention", id: 1, action: "dismiss" }, telegram);
    const b = await f.cards.apply({ kind: "attention", id: 2, action: "dismiss" }, web);
    expect({ ...a, answer: undefined, stamp: undefined, detail: undefined }).toEqual({ ...b, answer: undefined, stamp: undefined, detail: undefined });
    expect(a).toMatchObject({ ok: true, outcome: "applied", drop: true });
    const deps = attentionDepsFrom({ ledger: f.ledger, cfg: { ...f.cfg, engineTimeouts: { ...f.cfg.engineTimeouts!, worktreeRemoveMs: 1234 } } });
    expect(deps.worktreeRemoveMs).toBe(1234);
  });

  test("a stale stamp is already with the earlier action; a missing stamp skips the check", async () => {
    const f = fixture();
    reconcile(f.ledger, "engine", "gold", [item], 100);
    const first = await f.cards.apply({ kind: "attention", id: 1, action: "snooze", stamp: "o.0" }, web);
    expect(first).toMatchObject({ ok: true });
    expect(first.stamp).toMatch(/^s\./); // snoozed now; the stamp counts the journal row of this action
    const stale = await f.cards.apply({ kind: "attention", id: 1, action: "dismiss", stamp: "o.0" }, telegram);
    expect(stale).toMatchObject({ outcome: "already", code: "already" });
    expect(stale.answer).toMatchObject({ action: "snooze", via: "web" });
    expect(f.ledger.attentionById(1)!.dismissed).toBe(false);
    // No stamp: the kind's own rules judge it (a snoozed item can still be dismissed).
    expect(await f.cards.apply({ kind: "attention", id: 1, action: "dismiss" }, telegram)).toMatchObject({ ok: true });
  });

  test("attentionStamp encodes open, snoozed, resolved, the todo and the last journal id", () => {
    expect(attentionStamp({}, 0, 10)).toBe("o.0");
    expect(attentionStamp({ snoozedUntil: 50 }, 3, 10)).toBe("s.3");
    expect(attentionStamp({ snoozedUntil: 5 }, 3, 10)).toBe("o.3");
    expect(attentionStamp({ resolvedAt: 5, todoId: 9 }, 4, 10)).toBe("rt9.4");
  });

  test("an unknown item is gone; an action refused by the module is refused with its reason", async () => {
    const f = fixture();
    expect(await f.cards.apply({ kind: "attention", id: 77, action: "dismiss" }, web)).toMatchObject({ outcome: "gone" });
    reconcile(f.ledger, "engine", "gold", [item], 100);
    const r = await f.cards.apply({ kind: "attention", id: 1, action: "remove" }, web);
    expect(r).toMatchObject({ outcome: "refused", code: "refused" });
    expect(r.detail).toBeTruthy();
  });
});

describe("tool calls", () => {
  function toolFixture(provider: "claude" | "codex" = "claude", refuseBackground = false) {
    const f = fixture();
    const s = f.registry.add({ id: "s1", source: "neo", folder: "/home/eticket-v3", task: "t", chatId: 1, createdAt: 0 }, 0);
    let running = true;
    f.registry.attachControl(s.id, {
      followUp: () => {}, interrupt: async () => {},
      tools: {
        provider,
        running: () => (running ? [{ toolUseId: "toolu_A", tool: "Bash", summary: "sleep 600", since: 0 }] : []),
        background: async () => (refuseBackground ? { ok: false, reason: "unsupported" } : { ok: true }),
        stop: async () => ({ ok: true }),
      },
    } as never);
    return { f, end: () => void (running = false) };
  }

  test("stop from either surface goes through controlTool; an ended call is gone", async () => {
    const { f, end } = toolFixture();
    const a = await f.cards.apply({ kind: "tool", sessionId: "s1", toolUseId: "toolu_A", action: "stop" }, telegram);
    expect(a).toMatchObject({ ok: true, code: "done", drop: true });
    const b = await f.cards.apply({ kind: "tool", sessionId: "s1", toolUseId: "toolu_A", action: "stop" }, web);
    expect(b.ok).toBe(true);
    end();
    expect(await f.cards.apply({ kind: "tool", sessionId: "s1", toolUseId: "toolu_A", action: "stop" }, web)).toMatchObject({ outcome: "gone", drop: true });
  });

  test("a refused background keeps the card (refused, no drop); the second action on a running subject is busy and names the surface", async () => {
    const { f } = toolFixture("claude", true);
    const r = await f.cards.apply({ kind: "tool", sessionId: "s1", toolUseId: "toolu_A", action: "background" }, telegram);
    expect(r).toMatchObject({ outcome: "refused", code: "refused" });
    expect(r.drop).toBeUndefined();
    const [x, y] = await Promise.all([
      f.cards.apply({ kind: "tool", sessionId: "s1", toolUseId: "toolu_A", action: "stop" }, telegram),
      f.cards.apply({ kind: "tool", sessionId: "s1", toolUseId: "toolu_A", action: "stop" }, web),
    ]);
    const busy = [x, y].find((z) => z.outcome === "busy")!;
    expect(busy).toBeDefined();
    expect(resultText(busy, tEn)).toContain("Telegram");
  });

  test("a Codex call stops as a whole turn and offers no Background on the engine side either", async () => {
    const { f } = toolFixture("codex");
    const r = await f.cards.apply({ kind: "tool", sessionId: "s1", toolUseId: "toolu_A", action: "stop" }, web);
    expect(r).toMatchObject({ ok: true });
    expect(r.detail).toContain("Codex");
  });
});

describe("inbox items", () => {
  const newItem = (f: Fx) => f.inbox.record({ from: "ann@example.com", subject: "Hi", text: "Hello" });

  test("Send asks one Allow/Deny card; nothing is sent before Allow; Deny sends nothing", async () => {
    const f = fixture({ gateway: true });
    const it = newItem(f);
    f.inbox.setDraft(it.id, "Thanks, Ann.");
    const sent = await f.cards.apply({ kind: "inbox", id: it.id, action: "send" }, web);
    expect(sent).toMatchObject({ ok: true, code: "sendAsked" });
    await tick();
    expect(f.fetched).toEqual([]);
    const pending = f.desk.pending();
    expect(pending).toHaveLength(1);
    expect(pending[0]!.reason).toContain("Thanks, Ann.");
    expect(f.desk.answer(pending[0]!.id, "deny", { via: "telegram", operatorId: 7 }).outcome).toBe("applied");
    await tick();
    expect(f.fetched).toEqual([]);
    expect(f.said.some((t) => t.includes("Send cancelled"))).toBe(true);
    expect(f.inbox.get(it.id)!.status).toBe("drafted");
    // Allow sends the approved version once.
    await f.cards.apply({ kind: "inbox", id: it.id, action: "send" }, telegram);
    await tick();
    f.desk.answer(f.desk.pending()[0]!.id, "allow", { via: "web", operatorId: 7 });
    await tick();
    expect(f.fetched).toEqual(["http://gw.test/send"]);
    expect(f.inbox.get(it.id)!.status).toBe("replied");
    expect(f.said.some((t) => t.includes("replied to ann@example.com"))).toBe(true);
  });

  test("Send with edited text sets the draft first and sends only that version; an edit made while it waits makes it stale", async () => {
    const f = fixture({ gateway: true });
    const it = newItem(f);
    f.inbox.setDraft(it.id, "first");
    const r = await f.cards.apply({ kind: "inbox", id: it.id, action: "send", text: "second", stamp: inboxStamp(f.inbox.get(it.id)!) }, web);
    expect(r.ok).toBe(true);
    expect(f.inbox.get(it.id)).toMatchObject({ draft: "second", draftVersion: 2 });
    await tick();
    f.inbox.setDraft(it.id, "third"); // an edit while the card waits
    f.desk.answer(f.desk.pending()[0]!.id, "allow", { via: "web", operatorId: 7 });
    await tick();
    expect(f.fetched).toEqual([]);
    expect(f.said.some((t) => t.includes("draft changed"))).toBe(true);
    // The old card (version 1) is changed now.
    expect(await f.cards.apply({ kind: "inbox", id: it.id, action: "send", stamp: "1" }, telegram)).toMatchObject({ outcome: "changed" });
  });

  test("no gateway is unavailable before any card; a second Send while one waits is busy", async () => {
    const off = fixture();
    const a = newItem(off);
    off.inbox.setDraft(a.id, "x");
    expect(await off.cards.apply({ kind: "inbox", id: a.id, action: "send" }, web)).toMatchObject({ outcome: "unavailable" });
    expect(off.desk.pending()).toHaveLength(0);
    const f = fixture({ gateway: true });
    const it = newItem(f);
    f.inbox.setDraft(it.id, "x");
    await f.cards.apply({ kind: "inbox", id: it.id, action: "send" }, telegram);
    const second = await f.cards.apply({ kind: "inbox", id: it.id, action: "send" }, web);
    expect(second).toMatchObject({ outcome: "busy" });
    expect(second.params).toMatchObject({ surface: "telegram" });
    expect(f.desk.pending()).toHaveLength(1);
  });

  test("an empty draft is refused before any card; a replied item is already", async () => {
    const f = fixture({ gateway: true });
    const it = newItem(f);
    expect(await f.cards.apply({ kind: "inbox", id: it.id, action: "send" }, web)).toMatchObject({ outcome: "refused" });
    expect(f.desk.pending()).toHaveLength(0);
    f.inbox.setStatus(it.id, "replied");
    expect(await f.cards.apply({ kind: "inbox", id: it.id, action: "send" }, web)).toMatchObject({ outcome: "already" });
  });

  test("a redraft blocks a stale Send both before and after the approval prompt", async () => {
    const f = fixture({ gateway: true });
    const it = newItem(f);
    f.inbox.setDraft(it.id, "first");
    const send = { kind:"inbox", id:it.id, action:"send", stamp:"1" } as const;
    f.inbox.setStatus(it.id, "with-agent");
    expect(await f.cards.apply(send, telegram)).toMatchObject({outcome:"refused"});
    expect(f.desk.pending()).toHaveLength(0);
    f.inbox.setStatus(it.id, "drafted");
    expect(await f.cards.apply(send, web)).toMatchObject({code:"sendAsked"});
    await tick();
    f.inbox.setStatus(it.id, "with-agent");
    f.desk.answer(f.desk.pending()[0]!.id, "allow", {via:"telegram",operatorId:7});
    await tick();
    expect(f.fetched).toEqual([]);
    expect(f.inbox.get(it.id)?.status).toBe("with-agent");
  });

  test("drafting runs the tainted brief with zero tools and announces the item when it ends", async () => {
    const f = fixture();
    const it = newItem(f);
    const r = await f.cards.apply({ kind: "inbox", id: it.id, action: "draft", stamp: "0" }, telegram);
    expect(r).toMatchObject({ ok: true, code: "drafting" });
    expect(f.inbox.get(it.id)!.status).toBe("with-agent");
    // A second draft while it runs is refused, not doubled.
    expect(await f.cards.apply({ kind: "inbox", id: it.id, action: "draft" }, web)).toMatchObject({ outcome: "refused" });
    await new Promise((r) => setTimeout(r, 60));
    expect(f.inbox.get(it.id)).toMatchObject({ status: "drafted", draft: "Dear customer, thanks." });
    expect(f.said.some((t) => t.includes("ann@example.com") && t.includes("drafted"))).toBe(true);
    expect(f.drafts).toHaveLength(1);
    expect(f.drafts[0]).toContain("Hello"); // the customer's text rode the brief; the run is the tainted, zero-tool one (ingress)
  });

  test("drafting with Codex as the own-work SDK is refused before any state changes", async () => {
    const f = fixture({ ownWork: "codex" });
    const it = newItem(f);
    const r = await f.cards.apply({ kind: "inbox", id: it.id, action: "draft" }, web);
    expect(r).toMatchObject({ outcome: "refused" });
    expect(r.detail).toContain("zero-tool");
    expect(f.inbox.get(it.id)!.status).toBe("new");
  });

  test("edit stages the text and returns the new stamp; delete removes the item; an unknown item is gone", async () => {
    const f = fixture();
    const it = newItem(f);
    const e = await f.cards.apply({ kind: "inbox", id: it.id, action: "edit", text: "  revised  " }, telegram);
    expect(e).toMatchObject({ ok: true, stamp: "1" });
    expect(f.inbox.get(it.id)).toMatchObject({ draft: "revised", status: "drafted" });
    expect(await f.cards.apply({ kind: "inbox", id: it.id, action: "edit" }, web)).toMatchObject({ outcome: "invalid" });
    expect(await f.cards.apply({ kind: "inbox", id: it.id, action: "delete" }, web)).toMatchObject({ ok: true, drop: true });
    expect(f.inbox.get(it.id)).toBeUndefined();
    expect(await f.cards.apply({ kind: "inbox", id: it.id, action: "delete" }, web)).toMatchObject({ outcome: "gone" });
  });
});

describe("result words", () => {
  test("resultLine prefers the module's own words, but a lost race always names the winner", () => {
    expect(resultLine({ code: "refused", detail: "still has 2 open steps" }, tEn)).toBe("still has 2 open steps");
    expect(resultLine({ code: "already", detail: "x", params: { answer: "Drop", surface: "web", ageMs: 2000 } }, tEn)).toContain("the console");
    expect(resultLine({ code: "resuming", params: { project: "gold" } }, tEn)).toBe("Answered — resuming gold");
  });
});
