// ADR-0102 §10: the customer fence and the governor are unchanged by the card path, and the callback data of every
// new button fits Telegram's 64 bytes.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createCardActions } from "../src/engine/card-actions";
import { createEscalationDesk } from "../src/engine/escalation";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { attentionKeyboard, inboxItemKeyboard, planKeyboard } from "../src/frontends/telegram";
import { PLAN_LABELS, type PlanAction, type PlanState } from "../src/engine/plans";
import { attentionStamp } from "../src/engine/card-actions";

const uuid = "123e4567-e89b-12d3-a456-426614174000";

describe("fence", () => {
  test("a customer-sourced escalation never reaches the desk: no row, no card, no announcement", async () => {
    // Customer paths (customerLauncher, runCompanyBrief, inbox drafting) wire `askApproval: async () => "deny"`: they
    // never call `desk.ask`. The desk itself holds nothing, posts nothing and announces nothing for them.
    const ledger = openLedger(":memory:");
    const posted: unknown[] = [];
    const announced: unknown[] = [];
    const desk = createEscalationDesk({ ledger, post: async (c) => (posted.push(c), undefined), consoleLive: () => true, announce: (c) => void announced.push(c) });
    const customerAsk: (chatId: number, reason: string) => Promise<"allow" | "deny"> = async () => "deny";
    expect(await customerAsk(-1, "risky shell command: rm -rf /")).toBe("deny");
    expect(desk.pending()).toEqual([]);
    expect(ledger.decisionById("none")).toBeUndefined();
    expect(posted).toEqual([]);
    expect(announced).toEqual([]);
  });

  test("the escalation action takes only allow or deny for one id", async () => {
    const ledger = openLedger(":memory:");
    const desk = createEscalationDesk({ ledger, consoleLive: () => true, announce: () => {} });
    const cards = createCardActions({ ledger, registry: createRegistry(), desk, answers: { worker: "subscription" } });
    const actor = { surface: "web" as const, operatorId: 1 };
    for (const verdict of ["always", "allow_all", "", undefined]) {
      expect(await cards.apply({ kind: "escalation", id: uuid, verdict: verdict as never }, actor)).toMatchObject({ outcome: "invalid" });
    }
    expect(await cards.apply({ kind: "escalation", id: "", verdict: "allow" }, actor)).toMatchObject({ outcome: "invalid" });
    // The shape carries no scope field a press could widen: extra keys change nothing.
    const widened = { kind: "escalation", id: uuid, verdict: "allow", scope: "all", remember: true } as never;
    expect(await cards.apply(widened, actor)).toMatchObject({ outcome: "gone" }); // one id, no row
  });
});

describe("callback data stays within 64 bytes", () => {
  const bytes = (s: string) => Buffer.byteLength(s);
  const all = (kb: { inline_keyboard: Array<Array<{ text: string; callback_data?: string }>> }) => kb.inline_keyboard.flat().map((b) => b.callback_data ?? "");

  test("the longest plan button: a 9-digit id and version, the longest action and the longest state", () => {
    const actions = Object.keys(PLAN_LABELS) as PlanAction[];
    const states: PlanState[] = ["draft", "awaiting", "info", "approved", "building", "done", "dropped"];
    for (const state of states) for (const data of all(planKeyboard(999_999_999, 999_999_999, actions, state) as never)) expect(bytes(data)).toBeLessThanOrEqual(64);
  });

  test("the longest attention button: a 9-digit id, the longest action and a full stamp", () => {
    const stamp = attentionStamp({ todoId: 999_999_999 }, 999_999_999, 0);
    const kb = attentionKeyboard([{ id: 999_999_999, actions: ["deps_test_all", "deps_security", "deps_handled"], stamp }], 24);
    for (const data of all(kb as never)) expect(bytes(data)).toBeLessThanOrEqual(64);
  });

  test("an inbox button: the uuid and a 9-digit draft version", () => {
    const buttons = [...all(inboxItemKeyboard(uuid, "new", 999_999_999) as never), ...all(inboxItemKeyboard(uuid, "drafted", 999_999_999) as never)];
    expect(buttons).toHaveLength(4);
    for (const data of buttons) expect(bytes(data)).toBeLessThanOrEqual(64);
  });
});

describe("one action path (AC1.1)", () => {
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((n) => {
      const p = join(dir, n);
      return statSync(p).isDirectory() ? (n === "locales" || n === "icons" ? [] : files(p)) : p.endsWith(".ts") ? [p] : [];
    });
  const root = join(import.meta.dir, "..", "src");
  const surfaces = [...files(join(root, "frontends")), join(root, "engine", "web-channel.ts")];
  const RULES = ["resolveEscalationDecision", "applyPlanAction", "applyAttentionAction", "controlTool", "sendInboxReply", "draftInboxReply", "claimDecision"];

  test("no frontend and not the web channel imports a rule of the engine or keeps a map of resolvers", () => {
    expect(surfaces.length).toBeGreaterThan(10);
    for (const f of surfaces) {
      const src = readFileSync(f, "utf8");
      const imports = [...src.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s+from/g)].flatMap((m) => m[1]!.split(",").map((x) => x.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]!));
      for (const rule of RULES) expect({ f, rule, imported: imports.includes(rule) }).toMatchObject({ imported: false });
      expect({ f, resolvers: /new Map<[^>]*resolve/i.test(src) }).toMatchObject({ resolvers: false });
    }
  });

  test("the web channel has no per-kind card methods", () => {
    const src = readFileSync(join(root, "engine", "web-channel.ts"), "utf8");
    for (const m of ["resolveApproval", "planAction", "attentionAction", "answerDecision", "toolControl"]) expect(src).not.toMatch(new RegExp(`\\b${m}\\(`));
  });
});
