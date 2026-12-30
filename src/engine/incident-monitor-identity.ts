import { z } from "zod";
import type { IncidentRow } from "./incidents";

export const MONITOR_INCIDENT_SOURCE = "service-monitor";
export const MONITOR_INCIDENT_PREFIX = "service-monitor:v1:";
export const isMonitorIncident = (incident: Pick<IncidentRow, "source" | "fingerprint">) =>
  incident.source === MONITOR_INCIDENT_SOURCE || incident.fingerprint.startsWith(MONITOR_INCIDENT_PREFIX);

export const monitorIncidentRef = z.strictObject({
  id: z.number().int().positive(), episode: z.string().regex(/^[a-f0-9]{64}$/),
});
export type MonitorIncidentRef = z.infer<typeof monitorIncidentRef>;
