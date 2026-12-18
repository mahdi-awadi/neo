import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openConnectionStore } from "../src/engine/connection-store";
import { servicePlan } from "../src/engine/service-adapters";
import { captureService, readServiceSummary } from "../src/engine/service-evidence";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const end of cleanup.splice(0)) end(); });
const now = Date.UTC(2026, 0, 10, 12);
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "neo-service-"));
  const directory = join(root, "connections");
  const selection = { project: "shop", environment: "staging", name: "release", account: "demo",
    credentialRef: "SHOP_READ", scope: "fixture.read", revision: "a".repeat(40),
    target: { service: "sentry", projectSlug: "checkout", issueId: "74", shortId: "SHOP-7" } };
  const db = openConnectionStore(directory);
  cleanup.push(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  const plan = servicePlan(selection);
  expect(db.configure(plan.connection)).toEqual({ ok: true, revision: 1 });
  const receipt = { ...plan.identity, url: plan.url, account: selection.account, revision: selection.revision, observedAt: now - 100 };
  const response = { id: "74", shortId: "SHOP-7", count: "87", status: "unresolved", project: { slug: "checkout" },
    lastRelease: { version: selection.revision }, title: "person@example.invalid", culprit: "private example" };
  const options = { root, directory, selection, revision: 1 };
  const summary = (project = "shop") => readServiceSummary(root, project, now, directory);
  return { db, root, directory, plan, options, summary, receipt, response };
}

test("offline imports need no key in Solo, replace only older observations and do not leak raw incident fields", async () => {
  const { root, directory, options, summary, receipt, response } = fixture();
  writeFileSync(join(root, "config.json"), JSON.stringify({ solo: { enabled: true } }));
  const deps = { now: () => now, read: async () => { throw Error("must never run"); } };
  expect(summary()).toEqual([]);
  for (let i = 0; i < 3; i++) await captureService(options, { receipt, response }, deps);
  expect(summary()).toHaveLength(1);
  expect(summary()[0]).toMatchObject({ count: 87, state: "open", issue: "SHOP-7", source: "import" });
  expect(summary("foreign")).toEqual([]);
  expect(readServiceSummary(join(root, "other"), "shop", now, directory)).toEqual([]);
  expect(readServiceSummary(root, "shop", now + 86_400_000, directory)).toEqual([]);
  const newer = { receipt: { ...receipt, observedAt: now }, response: { ...response, status: "resolved" } };
  await captureService(options, newer, deps);
  await expect(captureService(options, { receipt, response }, deps)).rejects.toThrow("older");
  await expect(captureService(options, { receipt: newer.receipt, response }, deps)).rejects.toThrow("conflict");
  await expect(captureService(options, { live: true }, deps)).rejects.toThrow("Solo");
  expect(summary()[0]!.state).toBe("resolved");
  for (const file of readdirSync(directory)) expect(readFileSync(join(directory, file), "utf8")).not.toMatch(/person@|private example/);
});

test("revocation, selection edits, scope changes and stale revisions invalidate evidence before any transport", async () => {
  const { db, options, plan, summary, receipt, response } = fixture();
  const deps = { now: () => now, read: async () => { throw Error("must never run"); } };
  await captureService(options, { receipt, response }, deps);
  expect(summary()).toHaveLength(1);
  const wrong = { ...options.selection, target: { ...options.selection.target, issueId: "75" } };
  await expect(captureService({ ...options, selection: wrong }, { live: true }, deps)).rejects.toThrow("pin");
  expect(db.configure(plan.connection).ok).toBe(true);
  expect(summary()).toEqual([]);
  await expect(captureService(options, { receipt, response }, deps)).rejects.toThrow("pin");
  await captureService({ ...options, revision: 2 }, { receipt, response }, deps);
  expect(summary()).toHaveLength(1);
  db.revoke(plan.identity);
  expect(summary()).toEqual([]);
  await expect(captureService({ ...options, revision: 2 }, { live: true }, deps)).rejects.toThrow("pin");
});

test("one explicit read uses the pinned shared request and a concurrent revocation cancels persistence", async () => {
  const { db, options, plan, summary, response } = fixture();
  let calls = 0;
  await captureService(options, { live: true }, { now: () => now, read: async (_, request, flags) => {
    expect(flags.solo).toBe(false);
    expect(request).toEqual({ ...plan.request, revision: 1 });
    calls++;
    return { ok: true as const, body: response };
  } });
  expect(calls).toBe(1);
  expect(summary()[0]?.source).toBe("read");
  await expect(captureService(options, { live: true }, { now: () => now, read: async () => {
    db.revoke(plan.identity);
    return { ok: true as const, body: response };
  } })).rejects.toThrow("pin");
  expect(summary()).toEqual([]);
});

test("web read never initializes missing storage and hides evidence in unsafe files", async () => {
  const { options, summary, root, directory, receipt, response } = fixture();
  expect(readServiceSummary(root, "shop", now, join(root, "missing"))).toEqual([]);
  expect(readdirSync(root)).not.toContain("missing");
  await captureService(options, { receipt, response }, { now: () => now });
  chmodSync(join(directory, "services.sqlite"), 0o644);
  expect(summary()).toEqual([]);
});

test("enabling Solo while a read is in flight blocks further admission and persistence", async () => {
  const { root, options, response, summary } = fixture();
  let admitted: boolean | undefined;
  await expect(captureService(options, { live: true }, { now: () => now, read: async (_, __, flags) => {
    writeFileSync(join(root, "config.json"), JSON.stringify({ solo: { enabled: true } }));
    admitted = flags.admitted?.();
    return { ok: true as const, body: response };
  } })).rejects.toThrow("Solo");
  expect(admitted).toBe(false);
  expect(summary()).toEqual([]);
});

test("a delayed read cannot replace evidence collected by a newer request", async () => {
  const { options, response, summary } = fixture();
  let clock = now - 2;
  await expect(captureService(options, { live: true }, { now: () => clock, read: async () => {
    clock++;
    await captureService(options, { live: true }, { now: () => clock, read: async () =>
      ({ ok: true as const, body: { ...response, status: "resolved" } }) });
    clock++;
    return { ok: true as const, body: response };
  } })).rejects.toThrow("older");
  expect(summary()[0]).toMatchObject({ state: "resolved", observedAt: now - 1 });
});

test("expire an observation that goes stale before the storage transaction", async () => {
  const { options, receipt, response, summary } = fixture();
  let at = receipt.observedAt + 86_400_000 - 1;
  await expect(captureService(options, { receipt, response }, { now: () => at++ })).rejects.toThrow("stale");
  expect(summary()).toEqual([]);
});
