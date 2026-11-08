// W6 T14 (spec §10.4): the change-set attention kinds, their class, subject, badge, reason and next step in EN and AR,
// the → todo brief templates for the catalogue kinds that can be fixed in a repository, and the cs.* card keys.
import { expect, test } from "bun:test";
import AR from "../src/frontends/web/locales/ar/console.json";
import EN from "../src/frontends/web/locales/en/console.json";
import { attentionActions } from "../src/engine/attention-actions";
import { explainAttention, whyEn } from "../src/engine/attention-explain";
import { ATTENTION_BRIEFS, attentionBrief } from "../src/engine/attention-briefs";
import { CATALOG_KINDS, CHANGESET_KINDS, CLASSED_KINDS, attentionClass } from "../src/engine/needs-you";
import { renderEngineCard, type Catalogue, type EngineCard } from "../src/engine/engine-decisions";
import { checkDecision } from "../src/engine/structured-question";
import type { AttentionRow } from "../src/engine/ledger";

const row = (over: Partial<AttentionRow>): AttentionRow => ({
  id: 1, project: "shop", folder: "/home/shop", source: "changeset", kind: "changeset_not_live", key: "k", title: "t", severity: "low",
  firstSeen: 0, lastSeen: 0, dismissed: false, ...over,
});
const get = (cat: unknown, path: string): unknown => path.split(".").reduce<unknown>((n, p) => (n && typeof n === "object" ? (n as Record<string, unknown>)[p] : undefined), cat);

test("compat_broken needs the operator; the other change-set kinds are housekeeping; the class table is whole", () => {
  expect(attentionClass("compat_broken")).toBe("needs_you");
  expect(attentionClass("changeset_not_live")).toBe("housekeeping");
  expect(attentionClass("compat_unchecked")).toBe("housekeeping");
  for (const k of [...CHANGESET_KINDS, ...CATALOG_KINDS]) expect(CLASSED_KINDS.has(k), k).toBe(true);
});

test("catalog_invalid, catalog_ignored, catalog_dangling, catalog_cycle and compat_unchecked get the → todo tap; the rest do not", () => {
  for (const kind of ["catalog_invalid", "catalog_ignored", "catalog_dangling", "catalog_cycle", "compat_unchecked"]) {
    expect(ATTENTION_BRIEFS[kind], kind).toBeDefined();
    expect(attentionActions({ kind }), kind).toContain("todo");
    expect(ATTENTION_BRIEFS[kind]!.task).toContain("push");
  }
  expect(attentionActions({ kind: "changeset_not_live" })).not.toContain("todo");
  expect(attentionActions({ kind: "compat_broken" })).not.toContain("todo");
  expect(attentionActions({ kind: "catalog_changed" })).toEqual(["accept", "reject", "snooze"]);
});

test("the brief fills the item's facts and tells the worker not to push", () => {
  const b = attentionBrief(row({ source: "catalog", kind: "catalog_invalid", project: "shop", facts: { project: "shop", reason: "name is missing" } }))!;
  expect(b).toContain("shop");
  expect(b).toContain("name is missing");
  expect(b).toContain("Do not push");
  const c = attentionBrief(row({ kind: "compat_unchecked", facts: { project: "shop-web", name: "shop-api", env: "prod" } }))!;
  expect(c).toContain("shop-web");
  expect(c).toContain("shop-api");
});

test("each new kind has a badge, a reason and a next step in EN and AR, and its facts fill the English reason", () => {
  const facts: Record<string, Record<string, string | number>> = {
    changeset_not_live: { ref: "cs-12 step 2", project: "shop-web", env: "prod", hours: 50, branch: "feature", base: "main" },
    compat_broken: { project: "shop-web", from: "a1b2c3d", name: "shop-api", others: "shop", to: "9f8e7d6", env: "prod" },
    compat_unchecked: { project: "shop-web", name: "shop-api", env: "prod" },
    changeset_removal_kept: { ref: "cs-12 step 3", project: "shop", sha: "a1b2c3d", branch: "main" },
  };
  for (const [kind, f] of Object.entries(facts)) {
    for (const cat of [EN, AR]) {
      for (const section of ["kind", "why", "next"]) expect(get(cat, `att.${section}.${kind}`), `${kind} ${section}`).toBeTypeOf("string");
    }
    const e = explainAttention(row({ kind, facts: f, source: "changeset" }));
    expect(e.badge).toBe(kind);
    expect(e.reasonOk, kind).toBe(true);
    expect(whyEn(e, 1000)).not.toContain("{{");
    expect(whyEn(e, 1000)).not.toContain("?");
  }
  expect(explainAttention(row({ kind: "compat_broken", facts: facts.compat_broken })).plain).toBe("shop-api");
  expect(explainAttention(row({ kind: "changeset_not_live", facts: facts.changeset_not_live })).plain).toBe("cs-12 step 2");
});

test("the cs.* card keys and deploy.card.compatLine exist in both catalogues with the same placeholders", () => {
  const keys = [
    "cs.card.title", "cs.card.context", "cs.card.step.provider", "cs.card.step.expand", "cs.card.step.consumer", "cs.card.step.contract",
    "cs.card.affected", "cs.card.checks.provider", "cs.card.checks.consumer", "cs.card.nothing", "cs.card.state",
    ...["approve", "reject", "retry", "skip", "confirm", "cancel", "handled", "keep"].map((a) => `cs.card.button.${a}`),
    ...["failed", "confirm", "coverage", "regressed", "split"].map((w) => `cs.leg.title.${w}`),
    "cs.leg.change", "cs.leg.detail", "cs.leg.waitingOn", "cs.leg.context", "deploy.card.compatLine",
  ];
  const ph = (s: string) => [...s.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort();
  for (const k of keys) {
    const a = get(EN, k);
    const b = get(AR, k);
    expect(a, k).toBeTypeOf("string");
    expect(b, k).toBeTypeOf("string");
    expect(ph(b as string), k).toEqual(ph(a as string));
  }
  expect(ph(get(EN, "deploy.card.compatLine") as string)).toEqual(["env", "failed", "ok", "unavailable", "unchecked"]);
});

test("every option a leg card can offer has a label, an explanation and the card passes the decision check", () => {
  const ids = ["retry", "skip", "keepBoth", "cancel", "keep", "live", "confirmAll", "continue", "approve", "reject"];
  const reasons = ["approve", "failed", "keepBoth", "confirm", "coverage", "regressed", "split", "splitCancel"];
  for (const id of ids) {
    expect(String(get(EN, `cs.card.button.${id}`)).length, id).toBeLessThanOrEqual(40);
    expect(get(AR, `cs.card.button.${id}`), id).toBeTypeOf("string");
    expect(get(EN, `cs.card.explain.${id}`), id).toBeTypeOf("string");
  }
  for (const r of reasons) expect(get(AR, `cs.card.reason.${r}`), r).toBeTypeOf("string");
  for (const why of ["failed", "confirm", "coverage", "regressed", "split"]) {
    const card: EngineCard = {
      kind: "changeset-leg", ref: `1:x:${why}`, titleKey: `cs.leg.title.${why}`, contextKey: "cs.leg.context",
      facts: { id: 1, seq: 2, project: "shop-web", role: "consumer", title: "rename price to amount", detail: "a check failed", waiting: "shop" },
      options: ["retry", "cancel"].map((id) => ({ id, labelKey: `cs.card.button.${id}`, explanationKey: `cs.card.explain.${id}` })),
      recommended: { id: "retry", reasonKey: "cs.card.reason.failed" },
      expand: (cat, f) => ({ lines: `${String(f.title)}\n${String(f.detail)}\n${String(f.waiting)}` }),
    };
    const input = renderEngineCard(card, EN as Catalogue);
    expect(checkDecision(input).ok, why).toBe(true);
  }
});
