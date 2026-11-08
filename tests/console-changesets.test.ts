// W6 T19 (AC S.3, S.4; spec §10.3): the console's change-sets panel and sheet, the catalogue block with Accept / Reject and the
// compatibility matrix, in both languages. In Arabic every id, sha, hash, count, environment and date sits in an LTR isolate.
import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import en from "../src/frontends/web/locales/en/console.json";
import ar from "../src/frontends/web/locales/ar/console.json";
import { createConsoleI18n } from "../src/frontends/web/i18n";
import { numericDate, type Fmt } from "../src/frontends/web/history";
import {
  catalogBlockHtml, changesetSheetHtml, changesetsPanelHtml, matrixHtml, type CatalogBlock, type CsItem, type CsSheet, type MatrixData,
} from "../src/frontends/web/changeset-render";
import { csCardView, csListView, type CsFacts } from "../src/engine/changeset-text";
import { cardView } from "../src/engine/deploy-card";
import { manifestHash } from "../src/engine/deploy-manifest";
import type { DeployManifest } from "../src/engine/deploy-types";
import type { DeployRow } from "../src/engine/ledger";
import { cardsHtml } from "../src/frontends/web/deploy-render";

const esc = (s: unknown): string => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
function fmt(lang: "en" | "ar"): Fmt {
  const i = createConsoleI18n(lang);
  return { esc, ltr: (s) => `<bdi dir="ltr" class="ref">${esc(s)}</bdi>`, iso: (s) => `<bdi>${esc(s)}</bdi>`, t: (k, v) => i.t(k, v ?? {}), tx: (k, v) => i.t(k, { ...v, interpolation: { escapeValue: false } }), date: numericDate };
}
const ltrRun = /<bdi dir="ltr" class="ref">([^<]*)<\/bdi>/g;
const noBareDigits = (h: string): void => {
  // The step sentences of the shared catalogue name the provider step by its number ("step 1"); that text is Telegram's too.
  const bare = h.replace(ltrRun, "").replace(/<[^>]*>/g, "").replace(/(الخطوة|خطوات|[Ss]tep) \d/g, "$1");
  expect(bare.match(/.{0,12}[0-9].{0,12}/g), bare).toBeNull();
};

const PLAN_HASH = "ab12cd34ef56".repeat(5).slice(0, 64);
const facts = (over: Partial<CsFacts> = {}): CsFacts => ({
  id: 12, title: "price to amount", kind: "breaking", provider: "shop", apis: ["shop-api"], envs: ["staging", "prod"], state: "proposed", planHash: PLAN_HASH,
  legs: [
    { key: "provider", seq: 1, project: "shop", role: "provider", state: "live", live: [{ env: "staging", state: "live" }, { env: "prod", state: "not_live" }] },
    { key: "web", seq: 2, project: "shop-web", role: "consumer", state: "held", live: [{ env: "staging", state: "unknown" }, { env: "prod", state: "not_applicable" }] },
  ],
  affected: [{ project: "reports", via: "shop-api" }], checks: [{ project: "shop", side: "provider", count: 6 }],
  ...over,
});
const item = (f = facts()): CsItem => ({ ...csListView([f])[0]!, card: csCardView(f) });
const MATRIX: MatrixData = {
  api: "shop-api", provider: "shop", envs: ["staging", "prod"],
  rows: [
    { consumer: "shop-web", cells: [{ env: "staging", result: "pass", sha: "9f8e7d6aaaa" }, { env: "prod", result: "fail", sha: "1a2b3c4bbbb" }] },
    { consumer: "shop-app", cells: [{ env: "staging", result: "not_checked" }, { env: "prod", result: "unavailable", sha: "0c0c0c0aaaa" }] },
  ],
};
const sheet = (): CsSheet => ({
  ...item(), matrices: [MATRIX],
  steps: [
    { key: "provider", seq: 1, project: "shop", role: "provider", state: "live", after: [], todoId: 77, handoff: "Use amount, not price." },
    { key: "web", seq: 2, project: "shop-web", role: "consumer", state: "held", after: ["provider"], reason: "waits on step 1" },
  ],
});
const HASH_A = "a".repeat(64);
const BLOCK: CatalogBlock = {
  project: "shop",
  accepted: {
    hash: "b".repeat(64), type: "service", lifecycle: "production", owner: "team-a",
    provides: [{ name: "shop-api", type: "openapi", contract: "openapi.yaml" }], consumes: ["pay-api"], dependsOn: [{ kind: "resource", name: "db" }],
    blast: { direct: ["shop-web", "shop-app"], transitive: ["reports"] },
  },
  waiting: { hash: HASH_A, removed: false, seenAt: Date.UTC(2026, 10, 7), warnings: [], lines: ["+ provides shop-api-next", "- consumes pay-api"] },
};

const keys = (o: unknown, p = ""): string[] =>
  o && typeof o === "object" ? Object.entries(o as Record<string, unknown>).flatMap(([k, v]) => keys(v, p ? `${p}.${k}` : k)) : [p];

test("the cs, catalog and compat catalogues have the same keys in both languages", () => {
  for (const sec of ["cs", "catalog", "compat"] as const) {
    expect(keys((ar as any)[sec]).sort(), sec).toEqual(keys((en as any)[sec]).sort());
  }
  for (const s of ["proposed", "running", "needs_operator", "done", "cancelled", "rejected", "expired", "superseded"]) expect(typeof (en as any).cs.state[s]).toBe("string");
  for (const s of ["held", "queued", "running", "checking", "ready", "live", "failed", "paused", "skipped", "cancelled"]) expect(typeof (en as any).cs.legState[s]).toBe("string");
  for (const s of ["live", "not_live", "unknown", "not_applicable"]) expect(typeof (en as any).cs.live[s]).toBe("string");
});

for (const lang of ["en", "ar"] as const) {
  test(`${lang}: the panel shows the timeline, a dot per environment, the approval buttons with the hash, and every figure is an LTR isolate`, () => {
    const h = changesetsPanelHtml([item()], fmt(lang));
    const runs = [...h.matchAll(ltrRun)].map((m) => m[1]);
    for (const want of ["#12", "staging", "prod", "1", "2", "6"]) expect(runs, want).toContain(want);
    expect(h).toContain(`data-act="cs-answer" data-id="12" data-action="approve" data-hash="${PLAN_HASH.slice(0, 12)}"`);
    expect(h).toContain('data-action="reject"');
    expect(h).toContain('data-act="cs-cancel" data-id="12"');
    expect(h).toContain('data-act="cs-open" data-id="12"');
    for (const st of ["live", "not_live", "unknown", "not_applicable"]) expect(h).toContain(`csd-${st}`);
    expect(h).not.toMatch(/\bcs\.[a-z]/);
    noBareDigits(h);
  });
  test(`${lang}: the sheet shows the plan, each step with its handoff and todo, and the matrix`, () => {
    const h = changesetSheetHtml(sheet(), fmt(lang));
    const runs = [...h.matchAll(ltrRun)].map((m) => m[1]);
    for (const want of ["#77", "9f8e7d6", "1a2b3c4", "0c0c0c0", "shop-api"]) expect(runs, want).toContain(want);
    expect(h).toContain("Use amount, not price.");
    expect(h).toContain('data-act="todo-open" data-id="77"');
    expect(h).toContain('data-act="compat-check" data-api="shop-api"');
    expect(h).not.toMatch(/\b(cs|compat|catalog)\.[a-z]/);
    noBareDigits(h);
  });
  test(`${lang}: the matrix has consumers as rows, environments as columns and a word per cell`, () => {
    const h = matrixHtml(MATRIX, fmt(lang));
    for (const r of ["pass", "fail", "unavailable", "not_checked"]) expect(h).toContain(`data-result="${r}"`);
    expect(h.match(/<tr>/g)?.length).toBe(3); // the head row and two consumers
    noBareDigits(h);
  });
  test(`${lang}: the catalogue block lists the entry and the waiting version with Accept and Reject on the full hash`, () => {
    const h = catalogBlockHtml(BLOCK, fmt(lang));
    const runs = [...h.matchAll(ltrRun)].map((m) => m[1]);
    for (const want of ["shop-api", "openapi.yaml", "pay-api", "resource:db", "2", "1", "a".repeat(12), "b".repeat(12), numericDate(Date.UTC(2026, 10, 7))]) expect(runs, want).toContain(want);
    expect(h).toContain(`data-act="catalog-answer" data-project="shop" data-action="accept" data-hash="${HASH_A}"`);
    expect(h).toContain(`data-action="reject" data-hash="${HASH_A}"`);
    expect(h).toContain("+ provides shop-api-next");
    expect(h).not.toMatch(/\b(cs|compat|catalog)\.[a-z]/);
    noBareDigits(h);
  });
}

test("Arabic text comes from the Arabic catalogue", () => {
  expect(changesetsPanelHtml([item()], fmt("ar"))).toContain((ar as any).cs.panel.title);
  expect(catalogBlockHtml(BLOCK, fmt("ar"))).toContain((ar as any).catalog.title);
  expect((ar as any).cs.panel.title).not.toBe((en as any).cs.panel.title);
});

test("hostile text is escaped; nothing to show renders nothing; a final change-set has no buttons", () => {
  const evil = facts({ title: "<img src=x onerror=1>", legs: [{ key: "p", seq: 1, project: "<script>x</script>", role: "provider", state: "held" }] });
  const h = changesetsPanelHtml([item(evil)], fmt("en"));
  expect(h).not.toContain("<img");
  expect(h).not.toContain("<script>");
  expect(changesetsPanelHtml([], fmt("en"))).toBe("");
  expect(catalogBlockHtml(null, fmt("en"))).toBe("");
  expect(catalogBlockHtml({ project: "x" }, fmt("en"))).toBe("");
  const done = changesetsPanelHtml([item(facts({ state: "done" }))], fmt("en"));
  expect(done).not.toContain("cs-answer");
  expect(done).not.toContain("cs-cancel");
});

test("a removed file shows its own heading and no diff lines", () => {
  const h = catalogBlockHtml({ project: "shop", waiting: { hash: HASH_A, removed: true, seenAt: 1, warnings: [], lines: [] } }, fmt("en"));
  expect(h).toContain((en as any).catalog.waitingRemoved);
});

test("app.ts wires the panels: the API calls, the delegated taps and the two-tap cancel", () => {
  const APP = readFileSync(join(import.meta.dir, "../src/frontends/web/app.ts"), "utf8");
  for (const s of ["changesetsPanelHtml", "catalogBlockHtml", "matrixHtml", "/api/changesets?state=open", "/api/catalog/", "/api/compat/check", 'case "cs-answer"', 'case "cs-cancel"', 'case "catalog-answer"', 'case "compat-check"', 'case "cs-open"', "confirmTap(armedFor(csArms"]) {
    expect(APP, s).toContain(s);
  }
  const HTML = readFileSync(join(import.meta.dir, "../src/frontends/web/index.html"), "utf8");
  expect(HTML).toContain('id="cspanel"');
  expect(HTML).toContain(".csdot");
});

// ---- the W5 leftover: the database line of a deploy card is complete ----
const D = (c: string) => `sha256:${c.repeat(64)}`;
function deployRow(m: Partial<DeployManifest>): DeployRow {
  const mf: DeployManifest = {
    v: 1, kind: "deploy", project: "shop", env: "prod", host: "prod-1", services: ["api"], images: { api: `r/api@${D("a")}` }, sha: "9f8e7d6aaaa", prevSha: "1a2b3c4bbbb",
    migrations: [], compat: "none", backup: true, autoRollback: false, evidence: { verificationId: 1, policyHash: "p" },
    verify: { windows: 2, windowMs: 300_000, sampleMs: 30_000 }, prodConfigChanged: [], firstNeoDeploy: false, reason: "r", ...m,
  };
  return { id: 42, project: "shop", folder: "/f", env: "prod", host: "prod-1", kind: "deploy", state: "proposed", attempt: 0, manifest: mf, manifestHash: manifestHash(mf), proposalKey: "k", sha: mf.sha, digests: {}, prevDigests: {}, migrationCompat: "none", breakGlass: false, proposedBy: "x", createdAt: 0, updatedAt: 0 } as DeployRow;
}
const dbLine = (m: Partial<DeployManifest>, lang: "en" | "ar"): string => {
  const r = deployRow(m);
  const h = cardsHtml([{ id: r.id, project: r.project, env: r.env, state: r.state, hash: r.manifestHash, card: cardView(r, 0) }], fmt(lang));
  return h.split("</div>").find((x) => x.includes(lang === "en" ? "Database" : "قاعدة البيانات")) ?? "";
};
test("a deploy card with no migrations still says the backup and the rollback; unknown compatibility says so", () => {
  const none = dbLine({}, "en");
  expect(none).toContain((en as any).deploy.card.databaseNone);
  expect(none).toContain((en as any).deploy.card.backupFirst.trim());
  expect(none).toContain((en as any).deploy.card.noRollback);
  const rolls = dbLine({ autoRollback: true, backup: false }, "en");
  expect(rolls).toContain((en as any).deploy.card.rollsBack);
  expect(rolls).not.toContain((en as any).deploy.card.backupFirst.trim());
  const unknown = dbLine({ compat: "unknown" }, "en");
  expect(unknown).toContain((en as any).deploy.card.databaseUnknown);
  expect(unknown).not.toContain((en as any).deploy.card.databaseNone);
  expect(dbLine({ compat: "unknown" }, "ar")).toContain((ar as any).deploy.card.databaseUnknown);
  expect((en as any).deploy.card.databaseUnknown).toBe("Database: compatibility unknown, no earlier version to compare, treated as forward-only.");
});
