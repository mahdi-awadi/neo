import { expect, test } from "bun:test";
import { openLedger } from "../src/engine/ledger";
import { MONITOR_INCIDENT_PREFIX, MONITOR_INCIDENT_SOURCE } from "../src/engine/incident-monitor-identity";

test("ordinary incident source intake cannot claim the monitor namespace", () => {
  const ledger = openLedger(":memory:");
  try {
    const base = { project: "fixture", folder: "/fixture", env: "dev" as const, fingerprint: "legacy", title: "Headline",
      source: "command", count: 1, firstSeen: 10, lastSeen: 10 };
    const legacy = ledger.upsertIncidentFromSource(base, 10).row;
    const fingerprint = MONITOR_INCIDENT_PREFIX + "a".repeat(64);
    expect(() => ledger.upsertIncidentFromSource({ ...base, fingerprint }, 20)).toThrow();
    expect(() => ledger.upsertIncidentFromSource({ ...base, source: MONITOR_INCIDENT_SOURCE }, 20)).toThrow();
    expect(() => ledger.upsertIncidentFromSource({ ...base, fingerprint, source: MONITOR_INCIDENT_SOURCE }, 20)).toThrow();
    expect(ledger.listIncidents({ limit: 10 })).toEqual([legacy]);
    expect(() => ledger.upsertMonitorIncident({ ...base, source: MONITOR_INCIDENT_SOURCE }, 20)).toThrow();
    const trusted = { ...base, fingerprint, source: MONITOR_INCIDENT_SOURCE, title: "behavior" };
    const installed = ledger.upsertMonitorIncident(trusted, 20).row;
    expect(() => ledger.upsertIncidentFromSource({ ...base, fingerprint, title: "replacement" }, 30)).toThrow();
    expect(() => ledger.upsertMonitorIncident({ ...trusted, folder: "/different-checkout" }, 30)).toThrow();
    expect(ledger.incidentById(installed.id)).toEqual(installed);
  } finally { ledger.close?.(); }
});
