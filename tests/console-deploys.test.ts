// W5 T27 (AC S.3, S.4; spec §10.3, §10.4): the console's Environments and Hosts panels, the deploy attention
// kinds (class table, AR+EN explain templates) and the Adopt / Acknowledge taps. In Arabic every sha, digest,
// IP, port, version, count and date sits in an LTR isolate.
import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import en from "../src/frontends/web/locales/en/console.json";
import ar from "../src/frontends/web/locales/ar/console.json";
import { createConsoleI18n } from "../src/frontends/web/i18n";
import { numericDate, type Fmt } from "../src/frontends/web/history";
import { cardsHtml, environmentsHtml, hostsHtml, type EnvironmentsData, type HostView } from "../src/frontends/web/deploy-render";
import { cardView } from "../src/engine/deploy-card";
import { manifestHash } from "../src/engine/deploy-manifest";
import { DEPLOY_STATES, type DeployManifest } from "../src/engine/deploy-types";
import type { DeployRow } from "../src/engine/ledger";
import { openLedger } from "../src/engine/ledger";
// attention-explain first: it and needs-you import each other, and only this order initialises both.
import { badgeLabel, explainAttention, reasonComplete, whyEn } from "../src/engine/attention-explain";
import { attentionClass, CLASSED_KINDS, DEPLOY_KINDS } from "../src/engine/needs-you";
import { applyAttentionAction, attentionActions, attentionLabel, isAttentionAction } from "../src/engine/attention-actions";
import type { AttentionRow } from "../src/engine/ledger";

const esc = (s: unknown): string => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
function fmt(lang: "en" | "ar"): Fmt {
  const i = createConsoleI18n(lang);
  return { esc, ltr: (s) => `<bdi dir="ltr" class="ref">${esc(s)}</bdi>`, iso: (s) => `<bdi>${esc(s)}</bdi>`, t: (k, v) => i.t(k, v ?? {}), tx: (k, v) => i.t(k, { ...v, interpolation: { escapeValue: false } }), date: numericDate };
}
const ltrRun = /<bdi dir="ltr" class="ref">([^<]*)<\/bdi>/g;

const D = (c: string) => `sha256:${c.repeat(64)}`;
function manifest(over: Partial<DeployManifest> = {}): DeployManifest {
  return {
    v: 1, kind: "deploy", project: "shop", env: "prod", host: "prod-1", services: ["api", "worker"],
    images: { api: `r/api@sha256:5b1e${"0".repeat(56)}c0d2`, worker: `r/worker@sha256:77aa${"0".repeat(56)}0f19` },
    sha: "9f8e7d6aaaa", prevSha: "1a2b3c4bbbb", migrations: ["001", "002"], compat: "forward_only", backup: true, autoRollback: false,
    evidence: { verificationId: 1, policyHash: "p" }, verify: { windows: 2, windowMs: 300_000, sampleMs: 30_000 },
    prodConfigChanged: [], firstNeoDeploy: false, reason: "fix the price rounding", cause: { incidentId: 17 }, ...over,
  };
}
function row(over: Partial<DeployRow> = {}, m: Partial<DeployManifest> = {}): DeployRow {
  const mf = manifest(m);
  return {
    id: 42, project: "shop", folder: "/f", env: "prod", host: "prod-1", kind: "deploy", state: "proposed", attempt: 0,
    manifest: mf, manifestHash: manifestHash(mf), proposalKey: "k", sha: mf.sha, digests: {},
    prevDigests: { api: D("a"), worker: D("b"), web: D("c") }, migrationCompat: "forward_only", breakGlass: false,
    proposedBy: "the shop worker", threadId: 812, createdAt: 0, updatedAt: 0, ...over,
  };
}
const CTX = { commits: 12, liveSince: Date.UTC(2026, 10, 2), checks: 6, startWithinMs: 30 * 60_000 };
const NOW = Date.UTC(2026, 10, 7, 12);

const view = (r: DeployRow, ctx?: typeof CTX) => ({ id: r.id, project: r.project, env: r.env, state: r.state, hash: r.manifestHash, card: cardView(r, NOW, ctx) });
const DATA: EnvironmentsData = {
  frozen: false,
  targets: [
    {
      project: "shop", env: "prod", host: "prod-1", owner: "neo", hostFrozen: false, hostReachable: true,
      live: { sha: "1a2b3c4bbbb", digests: {}, at: Date.UTC(2026, 10, 2) },
      open: { id: 42, state: "proposed" },
      recent: [{ id: 41, state: "live", sha: "1a2b3c4bbbb", at: Date.UTC(2026, 10, 2) }, { id: 40, state: "rolled_back", sha: "0c0c0c0aaaa", at: Date.UTC(2026, 9, 28) }],
    },
    { project: "shop", env: "dev", host: "dev-1", owner: "external", hostFrozen: true, hostReachable: false, recent: [] },
  ],
  cards: [view(row(), CTX)],
};
const HOSTS: HostView[] = [
  { name: "prod-1", env: "prod", reachable: true, frozen: false, shimVersion: "1.4.2", diskFreeMb: 20480, lastOkAt: Date.UTC(2026, 10, 7, 11) },
  { name: "dev-1", env: "dev", reachable: false, frozen: true, frozenReason: "host_unknown_op" },
  { name: "new-1", env: "staging", reachable: null, frozen: false },
];

test("every line and button the card view can produce has a key in both catalogues", () => {
  const rows = [
    row(), row({ breakGlass: true }, { breakGlass: { reason: "site down", skips: ["tests"] } }),
    row({ kind: "rollback", state: "needs_operator", step: "up" }, { kind: "rollback", firstNeoDeploy: true, prevSha: undefined, migrations: [], prodConfigChanged: [".env.prod"], evidence: { pending: "revision_check" } }),
  ];
  for (const s of DEPLOY_STATES) rows.push(row({ state: s }));
  for (const lang of [en, ar]) {
    const get = (k: string): unknown => k.split(".").reduce<unknown>((x, p) => (x && typeof x === "object" ? (x as Record<string, unknown>)[p] : undefined), lang);
    for (const r of rows) {
      const v = cardView(r, NOW, CTX);
      for (const l of v.lines) expect(typeof get(l.key), l.key).toBe("string");
      for (const b of v.buttons) expect(typeof get(b.key), b.key).toBe("string");
    }
    for (const s of DEPLOY_STATES) expect(typeof get(`deploy.state.${s}`), s).toBe("string");
    for (const a of ["approve", "reject", "confirm", "rollback", "keep", "handled", "retry"]) expect(typeof get(`deploy.card.button.${a}`), a).toBe("string");
  }
});

for (const lang of ["en", "ar"] as const) {
  test(`${lang}: the Environments panel shows rows, the open card and its buttons, and every figure is an LTR isolate`, () => {
    const h = environmentsHtml(DATA, fmt(lang));
    const runs = [...h.matchAll(ltrRun)].map((m) => m[1]);
    for (const want of ["1a2b3c4", "9f8e7d6", "#42", "#41", "#40", "0c0c0c0", numericDate(Date.UTC(2026, 10, 2)), "sha256:5b1e…c0d2", "12", "6", "30"]) expect(runs, want).toContain(want);
    // Buttons carry the card id, the action and the FULL hash (the route refuses a short one).
    expect(h).toContain(`data-act="deploy-answer" data-id="42" data-action="approve" data-hash="${row().manifestHash}"`);
    expect(h).toContain('data-action="reject"');
    expect(h).toContain('data-env="prod"');
    expect(h).not.toContain("deploy."); // no raw key leaks
    const bare = h.replace(ltrRun, "").replace(/<[^>]*>/g, "");
    expect(bare.match(/.{0,12}[0-9].{0,12}/g), bare).toBeNull();
  });
  test(`${lang}: the Hosts panel shows state, shim, disk and the Acknowledge button on a frozen host`, () => {
    const h = hostsHtml(HOSTS, fmt(lang));
    const runs = [...h.matchAll(ltrRun)].map((m) => m[1]);
    for (const want of ["1.4.2", "20480", numericDate(Date.UTC(2026, 10, 7))]) expect(runs, want).toContain(want);
    expect(h).toContain('data-act="host-ack" data-name="dev-1"');
    expect(h).not.toContain('data-name="prod-1"');
    expect(h).not.toContain("deploy.");
    const bare = h.replace(ltrRun, "").replace(/<[^>]*>/g, "");
    expect(bare.match(/.{0,12}[0-9].{0,12}/g), bare).toBeNull();
  });
}

test("Arabic text comes from the Arabic catalogue", () => {
  expect(environmentsHtml(DATA, fmt("ar"))).toContain((ar as any).deploy.env.title);
  expect(hostsHtml(HOSTS, fmt("ar"))).toContain((ar as any).deploy.hosts.title);
  expect((ar as any).deploy.env.title).not.toBe((en as any).deploy.env.title);
});

test("hostile text is escaped; nothing to show renders nothing", () => {
  const evil = row({ proposedBy: "<img src=x onerror=1>" }, { reason: "<script>x</script>" });
  const h = cardsHtml([view(evil)], fmt("en"));
  expect(h).not.toContain("<img");
  expect(h).not.toContain("<script>");
  expect(environmentsHtml({ frozen: false, targets: [], cards: [] }, fmt("en"))).toBe("");
  expect(hostsHtml([], fmt("en"))).toBe("");
});

test("a final card has no buttons; a frozen deploy system says so", () => {
  const h = environmentsHtml({ ...DATA, frozen: true, cards: [view(row({ state: "live" }))] }, fmt("en"));
  expect(h).not.toContain("deploy-answer");
  expect(h).toContain((en as any).deploy.env.frozen);
});

test("app.ts wires the panels: the API calls, the delegated taps and the host tap", () => {
  const APP = readFileSync(join(import.meta.dir, "../src/frontends/web/app.ts"), "utf8");
  expect(APP).toContain("environmentsHtml");
  expect(APP).toContain("hostsHtml");
  expect(APP).toContain("/api/deploys?project=");
  expect(APP).toContain("/api/hosts");
  expect(APP).toContain('case "deploy-answer"');
  expect(APP).toContain('case "host-ack"');
  expect(APP).toContain("/api/deploy/answer");
  expect(APP).toContain("/api/hosts/acknowledge");
  const SHELL = readFileSync(join(import.meta.dir, "../src/frontends/web/index.html"), "utf8");
  expect(SHELL).toContain('id="hostspanel"');
  expect(SHELL).toContain(".denv");
});

// ── Attention kinds (spec §10.4) ──────────────────────────────────────────────────────────────────
const NEEDS = ["registry_problem", "host_unreachable", "host_mismatch", "host_unknown_op", "host_drift", "deploy_key_problem", "shim_outdated", "host_disk_low", "deploy_stuck", "deploy_rollback_failed", "policy_unavailable"];
const HOUSE = ["undeployed", "version_unconfirmed", "deploy_slow_step"];

test("every deploy kind is in the class table with the spec's class", () => {
  expect([...(DEPLOY_KINDS as readonly string[])].sort()).toEqual([...NEEDS, ...HOUSE].sort());
  for (const k of NEEDS) { expect(CLASSED_KINDS.has(k), k).toBe(true); expect(attentionClass(k), k).toBe("needs_you"); }
  for (const k of HOUSE) { expect(CLASSED_KINDS.has(k), k).toBe(true); expect(attentionClass(k), k).toBe("housekeeping"); }
});

const FACTS: Record<string, Record<string, string | number>> = {
  host_unreachable: { host: "prod-1", env: "prod", fails: 3 },
  host_mismatch: { host: "prod-1", env: "prod" },
  host_unknown_op: { host: "prod-1", env: "prod", count: 2 },
  host_drift: { host: "prod-1", env: "prod", services: 2 },
  deploy_key_problem: { host: "prod-1", env: "prod" },
  shim_outdated: { host: "prod-1", env: "prod", version: "1.0.0", minVersion: "1.2.0" },
  host_disk_low: { host: "prod-1", env: "prod", freeMb: 100, minMb: 2048 },
  undeployed: { env: "prod", count: 4, hours: 30 },
};
const arow = (kind: string, facts?: Record<string, string | number>): AttentionRow => ({
  id: 7, project: "shop", folder: "/f", source: "deploy", kind, key: "k", title: `title of ${kind}`, severity: "normal", firstSeen: 0, lastSeen: 0, dismissed: false, ...(facts ? { facts } : {}),
});

test("each deploy kind has an AR and an EN badge and reason, and its facts fill the reason", () => {
  for (const k of [...NEEDS, ...HOUSE]) {
    expect(typeof (en as any).att.kind[k], `en kind ${k}`).toBe("string");
    expect(typeof (ar as any).att.kind[k], `ar kind ${k}`).toBe("string");
    expect(typeof (en as any).att.why[k], `en why ${k}`).toBe("string");
    expect(typeof (ar as any).att.why[k], `ar why ${k}`).toBe("string");
    const e = explainAttention(arow(k, FACTS[k]));
    expect(e.badge).toBe(k);
    expect(reasonComplete(e), k).toBe(true);
    expect(whyEn(e, 1000), k).not.toContain("?");
    expect(badgeLabel(k)).not.toBe((en as any).att.kind.other);
  }
  // The two kinds with a tap explain what the tap does.
  for (const k of ["host_drift", "host_unknown_op"]) { expect(typeof (en as any).att.next[k]).toBe("string"); expect(typeof (ar as any).att.next[k]).toBe("string"); }
  expect(explainAttention(arow("host_unreachable", FACTS.host_unreachable)).plain).toBe("prod-1");
});

test("the taps: Adopt current on host_drift, Acknowledge on host_unknown_op", () => {
  expect(attentionActions({ kind: "host_drift" })).toEqual(["adopt", "snooze", "dismiss"]);
  expect(attentionActions({ kind: "host_unknown_op" })).toEqual(["ack", "snooze", "dismiss"]);
  expect(attentionActions({ kind: "host_unreachable" })).toEqual(["snooze", "dismiss"]);
  expect(isAttentionAction("adopt")).toBe(true);
  expect(isAttentionAction("ack")).toBe(true);
  expect(attentionLabel("adopt", 24)).toBe("adopt current");
  expect(attentionLabel("ack", 24)).toBe("acknowledge");
  for (const a of ["adopt", "ack"]) expect(typeof (en as any).attention[a]).toBe("string");
  for (const a of ["adopt", "ack"]) expect(typeof (ar as any).attention[a]).toBe("string");
});

function rig(kind: string, key: string, facts: Record<string, string | number>) {
  const ledger = openLedger(":memory:");
  ledger.insertAttention({ project: "shop", folder: "/f", source: "deploy", kind, key, title: "t", severity: "normal", facts }, 1000);
  const id = ledger.attentionRows("shop", "deploy")[0]!.id;
  const calls: string[][] = [];
  const deploy = {
    adopt: (p: string, e: string, by: string) => (calls.push(["adopt", p, e, by]), { ok: true, text: `The running images of ${p}/${e} are now the live version.` }),
    acknowledge: (h: string, by: string) => (calls.push(["ack", h, by]), `host ${h}: acknowledged by ${by}; deploys are allowed again`),
  };
  return { ledger, id, calls, deps: { ledger, snoozeMs: 1000, deploy } };
}

test("Adopt calls the runner with the item's project and env, then resolves the item", async () => {
  const r = rig("host_drift", "prod-1:shop:prod", { host: "prod-1", env: "prod", services: 1 });
  const out = await applyAttentionAction(r.deps, r.id, "adopt", 5000);
  expect(out.ok).toBe(true);
  expect(r.calls).toEqual([["adopt", "shop", "prod", expect.any(String)]]);
  expect(r.ledger.attentionById(r.id)!.resolvedAt).toBe(5000);
});

test("Adopt refused by the runner keeps the item; Adopt on another kind is refused", async () => {
  const r = rig("host_drift", "prod-1:shop:prod", { host: "prod-1", env: "prod", services: 1 });
  r.deps.deploy.adopt = () => ({ ok: false, text: "A deploy of shop/prod is running; adopt after it ends." });
  const out = await applyAttentionAction(r.deps, r.id, "adopt", 5000);
  expect(out.ok).toBe(false);
  expect(out.text).toContain("running");
  expect(r.ledger.attentionById(r.id)!.resolvedAt).toBeUndefined();
  const o = rig("host_disk_low", "prod-1", { host: "prod-1", env: "prod", freeMb: 1, minMb: 2 });
  expect((await applyAttentionAction(o.deps, o.id, "adopt", 5000)).ok).toBe(false);
  expect(o.calls).toEqual([]);
});

test("Adopt decides on the structured result, not on the text; the real actor is passed (review 20)", async () => {
  const r = rig("host_drift", "prod-1:shop:prod", { host: "prod-1", env: "prod", services: 1 });
  r.deps.deploy.adopt = () => ({ ok: false, text: "The running images of shop/prod are not known." });
  const refused = await applyAttentionAction(r.deps, r.id, "adopt", 5000);
  expect(refused.ok).toBe(false);
  expect(r.ledger.attentionById(r.id)!.resolvedAt).toBeUndefined();
  const q = rig("host_drift", "prod-1:shop:prod", { host: "prod-1", env: "prod", services: 1 });
  const done = await applyAttentionAction(q.deps, q.id, "adopt", 5000, "telegram:42");
  expect(done.ok).toBe(true);
  expect(q.calls).toEqual([["adopt", "shop", "prod", "telegram:42"]]);
});

test("Acknowledge calls the heartbeat with the host and resolves the item; a missing deploy wiring answers unavailable", async () => {
  const r = rig("host_unknown_op", "prod-1", { host: "prod-1", env: "prod", count: 2 });
  const out = await applyAttentionAction(r.deps, r.id, "ack", 5000);
  expect(out.ok).toBe(true);
  expect(r.calls).toEqual([["ack", "prod-1", expect.any(String)]]);
  const u = rig("host_unknown_op", "prod-1", { host: "prod-1", env: "prod", count: 2 });
  const none = await applyAttentionAction({ ledger: u.ledger, snoozeMs: 1000 }, u.id, "ack", 5000);
  expect(none.ok).toBe(false);
  expect(none.text).toContain("unavailable");
});
