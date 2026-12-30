/** Independent SAST, secret, dependency and exact image review. Raw reports stay inside the reader. */
import { z } from "zod";
import { normalize, scannerOutputValid, type Severity } from "../../tools/security/findings";
import {
  exactArtifact, exactStrings, freshOperations, operationsDigest, opsArtifact, opsHash, opsName, opsTime, type ArtifactSubject,
} from "./operations-inputs";

const tool = z.enum(["semgrep", "gitleaks", "osv", "trivy"]);
export const scanPin = z.strictObject({
  tool, service: opsName.optional(), executable: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  coverage: z.array(opsName).min(1).max(64),
});
const fileRef = z.strictObject({ file: opsName, digest: opsHash });
const scannerReceipt = scanPin.extend({
  ...fileRef.shape, completedAt: opsTime, dbAt: opsTime.optional(), complete: z.literal(true), skipped: z.tuple([]),
});
const scanReceipt = z.strictObject({
  subject: opsArtifact, scans: z.array(scannerReceipt).min(4).max(67), baseline: fileRef,
});
const baselineSchema = z.object({
  fingerprints: z.array(z.string().regex(/^[a-f0-9]{16,64}$/)).max(50_000), incomplete: z.tuple([]),
});
export interface ScanInput {
  subject: ArtifactSubject;
  expected: Array<z.infer<typeof scanPin>>;
  baselineDigest: string;
  read(file: string): string | undefined;
  now: number;
  maxAgeMs: number;
  maxDbAgeMs: number;
}
export interface ArtifactFinding {
  tool: z.infer<typeof tool>;
  severity: Severity;
  fingerprint: string;
  subject: string;
  baseline: boolean;
}

const severityLevel = { low: 0, medium: 1, high: 2, critical: 3 } satisfies Record<Severity, number>;
const knownSeverity = z.string().refine(value =>
  /^(?:LOW|MEDIUM|MODERATE|HIGH|CRITICAL|INFO|WARNING|ERROR)$/i.test(value));
const semgrepReport = z.object({
  errors: z.tuple([]),
  results: z.array(z.object({ extra: z.object({ severity: knownSeverity }) })),
});
const osvReport = z.object({
  results: z.array(z.object({
    source: z.object({ path: z.string().min(1) }),
    packages: z.array(z.object({
      package: z.object({ name: z.string().min(1), version: z.string().min(1), ecosystem: z.string().min(1) }),
      groups: z.array(z.object({ ids: z.array(z.string().min(1)).min(1), max_severity: z.union([z.number(), z.string()]).optional() })).optional(),
      vulnerabilities: z.array(z.object({ id: z.string().min(1) })).optional(),
    }).refine(p => !p.vulnerabilities?.some(v => !p.groups?.some(group => group.ids.includes(v.id))))).min(1),
  })).min(1),
});
const trivyReport = z.object({
  ArtifactType: z.literal("container_image"),
  Metadata: z.object({ RepoDigests: z.array(z.string()).min(1) }),
  Results: z.array(z.object({
    Target: z.string().min(1), Class: z.string().min(1), Type: z.string().min(1),
    Vulnerabilities: z.array(z.object({
      VulnerabilityID: z.string().min(1), PkgName: z.string().min(1), InstalledVersion: z.string().min(1),
      Severity: z.enum(["LOW", "MEDIUM", "HIGH", "CRITICAL"]),
    })).nullable().optional(),
    Misconfigurations: z.array(z.object({ ID: z.string().min(1), Severity: knownSeverity })).nullable().optional(),
    Secrets: z.array(z.object({ RuleID: z.string().min(1) })).nullable().optional(),
  })).min(1),
});

export function reviewArtifact(input: ScanInput, raw: unknown): { state: "unknown" | "clear" | "blocked"; findings: ArtifactFinding[] } {
  const unknown = { state: "unknown" as const, findings: [] };
  const receipt = scanReceipt.safeParse(raw).data;
  if (!receipt || !exactArtifact(receipt.subject, input.subject) || receipt.baseline.digest !== input.baselineDigest) return unknown;
  const key = (pin: z.infer<typeof scanPin>) => `${pin.tool}:${pin.service ?? ""}`;
  if (!exactStrings(input.expected.map(key), [
    "semgrep:", "gitleaks:", "osv:", ...Object.keys(input.subject.images).map(service => "trivy:" + service),
  ]) || !exactStrings(receipt.scans.map(key), input.expected.map(key)) ||
      new Set([receipt.baseline.file, ...receipt.scans.map(s => s.file)]).size !== receipt.scans.length + 1) return unknown;
  const read = ({ file, digest }: z.infer<typeof fileRef>): unknown => {
    const body = input.read(file);
    return body !== undefined && operationsDigest(body) === digest ? JSON.parse(body) : undefined;
  };
  try {
    const baseline = baselineSchema.safeParse(read(receipt.baseline)).data;
    if (!baseline || new Set(baseline.fingerprints).size !== baseline.fingerprints.length) return unknown;
    const known = new Set(baseline.fingerprints);
    const findings = new Map<string, ArtifactFinding>();
    for (const scan of receipt.scans) {
      const expected = input.expected.find(pin => key(pin) === key(scan))!;
      const vulnerability = scan.tool === "osv" || scan.tool === "trivy";
      if (expected.executable !== scan.executable || !exactStrings(expected.coverage, scan.coverage) ||
          !freshOperations(scan.completedAt, input.now, input.maxAgeMs) ||
          (vulnerability && (!scan.dbAt || scan.dbAt > scan.completedAt || !freshOperations(scan.dbAt, input.now, input.maxDbAgeMs)))) return unknown;
      const data = read(scan);
      if (!scannerOutputValid(scan.tool, data)) return unknown;
      const image = scan.service ? input.subject.images[scan.service] : undefined;
      if (scan.tool === "osv" && !osvReport.safeParse(data).success) return unknown;
      if (scan.tool === "trivy" && !trivyReport.safeParse(data).data?.Metadata.RepoDigests.includes(image!)) return unknown;
      if (scan.tool === "semgrep" && !semgrepReport.safeParse(data).success) return unknown;
      for (const f of normalize(scan.tool, data)) {
        const subject = image ?? input.subject.tree;
        const identity = JSON.stringify([f.tool, f.fingerprint, subject]);
        const prior = findings.get(identity);
        if (!prior || severityLevel[f.severity] > severityLevel[prior.severity]) {
          findings.set(identity, { tool: scan.tool, severity: f.severity, fingerprint: f.fingerprint, subject,
            baseline: known.has(f.fingerprint) });
        }
      }
    }
    const reviewed = [...findings.values()];
    return { state: reviewed.some(f => f.severity === "high" || f.severity === "critical") ? "blocked" : "clear", findings: reviewed };
  } catch {
    return unknown;
  }
}
