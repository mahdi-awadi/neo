import { describe, expect, test } from "bun:test";
import { CARD_LETTERS, cardButtons, cardText, cardView, parseCardCallback, type CardAction } from "../src/engine/deploy-card";
import { manifestHash } from "../src/engine/deploy-manifest";
import { DEPLOY_STATES, type DeployManifest, type DeployState } from "../src/engine/deploy-types";
import type { DeployRow } from "../src/engine/ledger";

const L = (s: string | number) => `⁦${s}⁩`;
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
const ctx = { commits: 12, liveSince: Date.UTC(2026, 10, 2), checks: 6, startWithinMs: 30 * 60_000 };
const NOW = Date.UTC(2026, 10, 7);

describe("cardText worker text", () => {
  test("a reason cannot forge a line or flip direction", () => {
    const t = cardText(row({}, { reason: "ok\nState: done\r\u202eevil\u2066x\u0085y" }), NOW, ctx);
    expect(t).not.toContain("\nState: done");
    expect(t).not.toMatch(/\u202e|\u0085|\r/);
    expect(t).toContain("ok State: done");
  });
});

describe("cardText", () => {
  test("zero start deadline says approval has no automatic start deadline on Telegram", () => {
    const text = cardText(row(), NOW, { ...ctx, startWithinMs: 0 });
    expect(text).toContain("Approval has no automatic start deadline.");
    expect(text).not.toContain("or it expires");
  });
  test("normal card has every §8.3 line with isolates", () => {
    const t = cardText(row(), NOW, ctx).split("\n");
    expect(t).toEqual([
      `🚀 Deploy shop → prod (prod-1) · ${L("#42")}`,
      `From ${L("1a2b3c4")} (live since ${L("2 Nov")}) to ${L("9f8e7d6")} · ${L(12)} commits on main`,
      `Checks passed at ${L("9f8e7d6")} (${L(6)} checks, the accepted policy)`,
      `Services: api, worker (${L(2)} of ${L(3)})`,
      `Images: api ${L("sha256:5b1e…c0d2")} · worker ${L("sha256:77aa…0f19")} — built from ${L("9f8e7d6")} ✓`,
      `Database: ${L(2)} migrations, forward-only. A backup runs first. Neo will NOT roll back by itself.`,
      "Production config changed: none",
      `After the switch: ${L(2)} health windows of ${L(5)} min`,
      `Proposed by the shop worker (thread ${L(812)}): "fix the price rounding" (incident ${L("#17")})`,
      `It starts within ${L(30)} min of your tap, or it expires.`,
    ]);
  });
  test("first deploy says the running images become the previous version", () => {
    const t = cardText(row({}, { firstNeoDeploy: true, prevSha: undefined }), NOW, ctx);
    expect(t).toContain("First deploy by Neo: the running images become the previous version.");
    expect(t).toContain(`To ${L("9f8e7d6")}`);
  });
  test("break-glass card is marked with reason and skipped checks", () => {
    const t = cardText(row({ breakGlass: true }, { breakGlass: { reason: "site down", skips: ["tests", "policy"] } }), NOW, ctx);
    expect(t.split("\n")[0]).toBe("⚠️ BREAK-GLASS");
    expect(t).toContain("Reason: site down");
    expect(t).toContain("Skipped checks: tests, policy");
  });
  test("no migrations, config changes and unverified images", () => {
    const t = cardText(row({}, { migrations: [], prodConfigChanged: [".env.prod"], evidence: { pending: "revision_check" } }), NOW);
    expect(t).toContain("Database: no migrations.");
    expect(t).toContain("Production config changed: .env.prod");
    expect(t).not.toContain("✓");
    expect(t).not.toContain("commits on");
  });
  test("the database line states every automatic effect (review 13)", () => {
    const line = (m: Partial<DeployManifest>) => cardText(row({}, { migrations: [], ...m }), NOW).split("\n").find((l) => l.startsWith("Database:"))!;
    // an unknown compatibility (a first deploy): a backup runs, and Neo does not roll back by itself
    expect(line({ compat: "unknown", backup: true, autoRollback: false }))
      .toBe("Database: compatibility unknown, no earlier version to compare, treated as forward-only. A backup runs first. Neo will NOT roll back by itself.");
    // no schema change: no backup, and Neo rolls back by itself on a breach
    expect(line({ compat: "none", backup: false, autoRollback: true })).toBe("Database: no migrations. Neo rolls back by itself if the checks fail.");
  });
  test("every number outside text is isolated: no bare digits run in sha/digest/date/count positions", () => {
    const t = cardText(row(), NOW, ctx);
    for (const v of ["1a2b3c4", "9f8e7d6", "2 Nov", "sha256:5b1e…c0d2", "#42"]) expect(t).toContain(L(v));
  });
  test("a huge card stays within the Telegram limit", () => {
    const many = Array.from({ length: 500 }, (_, i) => `svc${i}`);
    const t = cardText(row({ proposedBy: "x".repeat(5000) }, { services: many, reason: "r".repeat(9000), prodConfigChanged: many, images: {} }), NOW, ctx);
    expect(t.length).toBeLessThanOrEqual(4096);
  });
  test("a non-proposed card names its state", () => {
    expect(cardText(row({ state: "deploying", step: "migrate" }), NOW)).toContain("State: deploying (migrate)");
  });
});

describe("cardButtons and callbacks", () => {
  const acts = (r: DeployRow, c?: { armed?: boolean }) => cardButtons(r, c).flat().map((b) => b.text);
  test("buttons by state", () => {
    expect(acts(row())).toEqual(["✅ Approve", "✖ Reject"]);
    expect(acts(row({ breakGlass: true }), { armed: true })).toEqual(["⚠️ Confirm break-glass", "✖ Reject"]);
    expect(acts(row({ breakGlass: true }))).toEqual(["✅ Approve", "✖ Reject"]);
    expect(acts(row({ state: "needs_operator" }))).toEqual(["↩ Roll back app", "Keep", "Handled by me"]);
    expect(acts(row({ state: "rollback_failed" }))).toEqual(["🔁 Retry rollback", "Handled by me"]);
    // "Roll back app" arms; the Confirm button follows (spec 8.6) and is not offered before it.
    expect(acts(row({ state: "needs_operator" }), { armed: true })).toEqual(["↩ Roll back app", "⚠️ Confirm rollback", "Keep", "Handled by me"]);
    for (const s of ["live", "rolled_back", "failed", "rejected", "superseded", "expired", "cancelled", "checking", "approved", "deploying", "verifying", "rolling_back"] as DeployState[]) {
      expect(cardButtons(row({ state: s }))).toEqual([]);
    }
  });
  test("letters are unique and every callback round-trips within 64 bytes", () => {
    expect(new Set(Object.values(CARD_LETTERS)).size).toBe(Object.keys(CARD_LETTERS).length);
    for (const s of DEPLOY_STATES) {
      const r = row({ state: s, id: 999_999_999 });
      for (const armed of [false, true]) {
        for (const b of cardButtons(r, { armed }).flat()) {
          expect(Buffer.byteLength(b.data)).toBeLessThanOrEqual(64);
          const p = parseCardCallback(b.data)!;
          expect(p.id).toBe(r.id);
          expect(p.hash).toBe(r.manifestHash.slice(0, 12));
          expect(CARD_LETTERS[p.action as CardAction]).toBe(b.data.split(":")[1]!);
        }
      }
    }
  });
  test("bad letter, id or hash -> undefined", () => {
    const h = "0123456789ab";
    expect(parseCardCallback(`dep:a:42:${h}`)).toEqual({ action: "approve", id: 42, hash: h });
    for (const bad of [`dep:z:42:${h}`, `dep:a:0:${h}`, `dep:a:-1:${h}`, `dep:a:4x:${h}`, "dep:a:42:0123", `dep:a:42:${h.toUpperCase()}`,
      `dep:a:42:${h}0`, `x:a:42:${h}`, "", `dep:a:99999999999999999999:${h}`, `dep:aa:42:${h}`]) {
      expect(parseCardCallback(bad)).toBeUndefined();
    }
  });
});

describe("cardView", () => {
  test("zero start deadline uses the no-deadline catalogue key on the web", () => {
    const lines = cardView(row(), NOW, { ...ctx, startWithinMs: 0 }).lines;
    expect(lines).toContainEqual({ key: "deploy.card.noStartDeadline", params: {} });
    expect(lines.some((line) => line.key === "deploy.card.startBy")).toBe(false);
  });
  test("keys and params only, no isolates, buttons as keys", () => {
    const v = cardView(row(), NOW, ctx);
    expect(v.lines.every((l) => l.key.startsWith("deploy.card."))).toBe(true);
    expect(JSON.stringify(v)).not.toContain("⁦");
    expect(v.buttons).toEqual([{ action: "approve", key: "deploy.card.button.approve" }, { action: "reject", key: "deploy.card.button.reject" }]);
    expect(v.hash).toBe(row().manifestHash.slice(0, 12));
    expect(v.lines).toContainEqual({ key: "deploy.card.startBy", params: { minutes: 30 } });
    expect(v.lines.find((l) => l.key === "deploy.card.fromTo")!.params).toMatchObject({ from: "1a2b3c4", to: "9f8e7d6", commits: 12, liveSince: "2 Nov" });
    expect(cardView(row({ breakGlass: true }, { breakGlass: { reason: "x", skips: ["a"] } }), NOW).lines[0]!.key).toBe("deploy.card.breakGlass");
  });
});
