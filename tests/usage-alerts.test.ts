// P0 T10 (ADR-0113 §5 0.3, A9, A10): the four usage alert kinds of the engine producer. Off by default.
import { expect, test } from "bun:test";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { listOpen } from "../src/engine/attention";
import { runEngineProducer, readAttentionCfg, readMeterFindings, usageAlertLines, USAGE_KINDS, type EngineProducerDeps } from "../src/engine/producers/engine";
import { attentionClass, CLASSED_KINDS } from "../src/engine/needs-you";
import { attentionActions } from "../src/engine/attention-actions";
import { explainAttention, whyEn } from "../src/engine/attention-explain";
import { METER_KEYS, type MeterFinding } from "../src/engine/direct-meter";
import { readUsageCfg } from "../src/engine/usage-cfg";
import type { Pace } from "../src/engine/pace";
import en from "../src/frontends/web/locales/en/console.json";
import ar from "../src/frontends/web/locales/ar/console.json";

const H = 3_600_000;
const T0 = Date.parse("2026-11-17T12:00:00Z");
const R = (T0 + 2.4 * 24 * H) / 1000;
const on = readUsageCfg({ alerts: { enabled: true } });
const pace = (o: Partial<Pace>): Pace => ({ type: "seven_day", share: 0.58, resetsAt: R, sampledAt: T0, elapsed: 0.66, daysLeft: 2.4, gained24h: 0.18, projected: 1.012, ...o });
const finding = (o: Partial<MeterFinding>): MeterFinding => ({ kind: "usage_fork_context", key: "s1/a1", runKey: "direct:s1", project: "eticket-v3", value: 300_000, at: T0 - H, ...o });

function rig(o: { cfg?: ReturnType<typeof readUsageCfg>; pace?: () => Pace[]; findings?: () => MeterFinding[] }) {
  const ledger = openLedger(":memory:");
  const deps: EngineProducerDeps = {
    ledger, registry: createRegistry(), neoFolder: "/home/neo",
    cfg: { ...readAttentionCfg(undefined), approvalRemindMs: 30 * 60_000, companyFolder: "/home/neo/agent" },
    usage: { cfg: () => o.cfg ?? on, pace: o.pace ?? (() => []), findings: o.findings ?? (() => []) },
  };
  return { ledger, deps };
}
const items = (l: ReturnType<typeof openLedger>, now = T0) => listOpen(l, { now }).filter((r) => (USAGE_KINDS as readonly string[]).includes(r.kind));

test("projected share at the threshold opens one item per window and reset (A9)", () => {
  const r = rig({ pace: () => [pace({})] });
  runEngineProducer(r.deps, T0);
  runEngineProducer(r.deps, T0 + H);
  const open = items(r.ledger);
  expect(open.map((x) => [x.kind, x.key, x.project])).toEqual([["usage_pace_projected", `seven_day:${R}`, "neo"]]);
  // A projection under the threshold opens nothing; a new reset is a new item.
  const r2 = rig({ pace: () => [pace({ projected: 0.9 })] });
  runEngineProducer(r2.deps, T0);
  expect(items(r2.ledger)).toEqual([]);
  const r3 = rig({ pace: () => [pace({}), pace({ resetsAt: R + 7 * 86_400 })] });
  runEngineProducer(r3.deps, T0);
  expect(items(r3.ledger)).toHaveLength(2);
});

test("model week at 70% opens one item", () => {
  const r = rig({ pace: () => [pace({ type: "model:fable", share: 0.7, projected: undefined, gained24h: undefined }), pace({ type: "model:opus", share: 0.69, projected: undefined })] });
  runEngineProducer(r.deps, T0);
  expect(items(r.ledger).map((x) => [x.kind, x.key])).toEqual([["usage_model_week", `model:fable:${R}`]]);
});

test("fork findings open one item per fork transcript and one alert each (A10)", () => {
  const f = [finding({}), finding({ key: "s1/a2", value: 410_000 }), finding({ kind: "usage_session_burn", key: "direct:s1:7", value: 370_000_000 })];
  const r = rig({ findings: () => f });
  const res = runEngineProducer(r.deps, T0);
  expect(items(r.ledger).map((x) => [x.kind, x.key]).sort()).toEqual([["usage_fork_context", "s1/a1"], ["usage_fork_context", "s1/a2"], ["usage_session_burn", "direct:s1:7"]]);
  const lines = usageAlertLines(r.ledger, res.opened);
  expect(lines).toHaveLength(3);
  expect(lines.join("\n")).toContain("eticket-v3");
});

test("the same finding next tick opens nothing", () => {
  const r = rig({ findings: () => [finding({})] });
  expect(runEngineProducer(r.deps, T0).opened).toHaveLength(1);
  const again = runEngineProducer(r.deps, T0 + H);
  expect(again.opened).toEqual([]);
  expect(usageAlertLines(r.ledger, again.opened)).toEqual([]);
});

test("a finding past findingHours resolves its item", () => {
  let list = [finding({})];
  const r = rig({ findings: () => list });
  runEngineProducer(r.deps, T0);
  expect(items(r.ledger)).toHaveLength(1);
  list = [];
  runEngineProducer(r.deps, T0 + H);
  expect(items(r.ledger, T0 + H)).toEqual([]);
  // An old finding still in the meta is not an item at all.
  const old = rig({ findings: () => [finding({ at: T0 - 25 * H })] });
  runEngineProducer(old.deps, T0);
  expect(items(old.ledger)).toEqual([]);
});

test("alerts off raises nothing", () => {
  const r = rig({ cfg: readUsageCfg({}), pace: () => [pace({})], findings: () => [finding({})] });
  expect(runEngineProducer(r.deps, T0).opened).toEqual([]);
  expect(items(r.ledger)).toEqual([]);
});

test("a failing read keeps the live items", () => {
  let boom = false;
  const r = rig({ findings: () => { if (boom) throw new Error("x"); return [finding({})]; } });
  runEngineProducer(r.deps, T0);
  boom = true;
  runEngineProducer(r.deps, T0 + H);
  expect(items(r.ledger, T0 + H)).toHaveLength(1);
});

test("readMeterFindings reads the meter's meta and ignores a bad value", () => {
  const l = openLedger(":memory:");
  expect(readMeterFindings(l)).toEqual([]);
  l.setMeta(METER_KEYS.findings, [finding({}), { nonsense: true }], T0);
  expect(readMeterFindings(l)).toEqual([finding({})]);
  l.setMeta(METER_KEYS.findings, "bad", T0);
  expect(readMeterFindings(l)).toEqual([]);
});

test("the kinds are classed, offer snooze and dismiss only, and explain themselves in AR and EN", () => {
  for (const k of USAGE_KINDS) {
    expect(CLASSED_KINDS.has(k)).toBe(true);
    expect(attentionActions({ kind: k })).toEqual(["snooze", "dismiss"]);
    for (const part of ["kind", "why", "next"] as const) {
      const a = (ar.att as unknown as Record<string, Record<string, string>>)[part]![k];
      const b = (en.att as unknown as Record<string, Record<string, string>>)[part]![k];
      expect(a, `ar ${part} ${k}`).toBeTruthy();
      expect(b, `en ${part} ${k}`).toBeTruthy();
      expect([...a!.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort()).toEqual([...b!.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort());
    }
  }
  expect(attentionClass("usage_pace_projected")).toBe("needs_you");
  expect(attentionClass("usage_session_burn")).toBe("housekeeping");
  const r = rig({ pace: () => [pace({})], findings: () => [finding({})] });
  runEngineProducer(r.deps, T0);
  for (const row of items(r.ledger)) {
    const e = explainAttention(row);
    expect(e.badge).toBe(row.kind);
    expect(e.reasonOk).toBe(true);
    expect(whyEn(e, T0)).not.toContain("?");
  }
});
