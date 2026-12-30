import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLedger } from "../src/engine/ledger";
import { readMonitorEpisode } from "../src/engine/incident-monitor";
import { monitorQuote, type QuoteObservation } from "./fixtures/operations/monitor";

test("exact reads produce one sustained incident, hold replays, clear and recur", async () => {
  const time = Date.now;
  let now = time();
  Date.now = () => now;
  const temporary = mkdtempSync(join(tmpdir(), "neo-incidents-"));
  const operator = join(temporary, "operator");
  const workRoot = join(temporary, "work");
  const project = "quote";
  const folder = join(workRoot, project);
  mkdirSync(operator, { mode: 0o700 });
  mkdirSync(folder, { recursive: true });
  const result = Bun.spawnSync(["git", "init", "-q", folder], { cwd: temporary });
  expect(result.success).toBe(true);
  const ledgerPath = join(operator, "ledger.sqlite");
  writeFileSync(ledgerPath, "", { mode: 0o600 });
  const ledger = openLedger(ledgerPath);
  const head = "a".repeat(40);
  const captureSha256 = "b".repeat(64);
  const observed: QuoteObservation = { head, status: 200, boxes: 1, page: "1 box", at: now - 20_000, captureSha256 };
  try {
    const fixture = monitorQuote({ operator, ledgerPath, workRoot, project, folder, contract: "Show two boxes.", observed });
    const tick = async () => {
      const monitor = fixture.open();
      try { return await monitor.tick(); }
      finally { monitor.close(); }
    };
    const report = () => {
      const monitor = fixture.open(true);
      try { return monitor.status().incidents; }
      finally { monitor.close(); }
    };
    const next = (boxes: number) => {
      now += 60_001;
      fixture.sample({ ...observed, boxes, page: boxes === 2 ? "2 boxes" : "1 box", at: now - 20_000 });
    };
    await tick();
    expect(report()).toEqual([]);
    now += 60_001;
    await tick();
    expect(report()).toEqual([]);
    next(1);
    await tick();
    const [opened] = report()!;
    expect(opened).toMatchObject({ status: "active", severity: "high", signal: "behavior", next: "review-dev-bug" });
    const id = opened!.id;
    const episode = opened!.episode;
    await Promise.all([tick(), tick()]);
    expect(ledger.listEvents({ kind: "monitor-incident" })).toHaveLength(1);
    expect(ledger.listIncidents({ limit: 100 })).toHaveLength(1);
    expect(ledger.todosForIncident(id)).toHaveLength(0);
    now += 60_001;
    await tick();
    expect(report()?.[0]).toMatchObject({ id, episode, next: "review-dev-bug" });
    expect(ledger.listEvents({ kind: "monitor-incident" })).toHaveLength(1);
    next(2);
    await tick();
    expect(report()?.[0]).toMatchObject({ id, episode, status: "cleared" });
    expect(ledger.incidentById(id)?.state).toBe("open");
    next(1);
    await tick();
    expect(report()?.[0]).toMatchObject({ id, episode, status: "cleared" });
    next(1);
    await tick();
    expect(report()?.[0]).toMatchObject({ id, status: "active" });
    expect(report()?.[0]?.episode).not.toBe(episode);
    expect(ledger.incidentById(id)?.reopenedCount).toBe(1);
    expect(ledger.listEvents({ kind: "monitor-incident" })).toHaveLength(3);
    fixture.revoke();
    expect(report()?.[0]).toMatchObject({ id, reason: "evidence-unavailable", next: "review-evidence" });
    expect(readMonitorEpisode(ledger, id)?.signal).toBe("behavior");
    expect(JSON.stringify({ report: report(), events: ledger.listEvents({ kind: "monitor-incident" }) })).not.toMatch(/quote-canary|metrics\.example|synthetic-quote/);
  } finally {
    ledger.close?.();
    rmSync(temporary, { recursive: true, force: true });
    Date.now = time;
  }
});
