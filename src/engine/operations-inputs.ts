/** Shared identifiers for independent operations evidence. */
import { z } from "zod";
import { workspaceSha256 } from "./main-workspace-file-access";

export const operationsDigest = workspaceSha256;
export const opsHash = z.string().regex(/^[a-f0-9]{64}$/);
export const opsCommit = z.string().regex(/^[a-f0-9]{40}$/);
export const opsImage = z.string().regex(/^[^\s@]+@sha256:[a-f0-9]{64}$/);
export const opsName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/);
export const opsTime = z.int().positive();
export const opsEnvironment = z.enum(["dev", "prod"]);
export const opsArtifact = z.strictObject({
  project: opsName, checkout: opsHash, environment: opsEnvironment, host: opsName, sha: opsCommit,
  tree: opsCommit, manifest: opsHash, images: z.record(opsName, opsImage),
});

export type ArtifactSubject = z.infer<typeof opsArtifact>;

export function exactStrings<T>(a: readonly T[], b: readonly T[]) {
  return a.length === b.length && new Set(a).size === a.length && new Set(b).size === b.length && a.every(x => b.includes(x));
}

export function exactImages(actual: Record<string, string>, expected: Record<string, string>, services = Object.keys(expected)) {
  return services.length > 0 && services.length <= 64 && exactStrings(services, Object.keys(expected)) &&
    exactStrings(services, Object.keys(actual)) && services.every(name =>
      opsImage.safeParse(expected[name]).success && actual[name] === expected[name]);
}

export function exactArtifact(actual: ArtifactSubject, expected: ArtifactSubject) {
  return actual.project === expected.project && actual.checkout === expected.checkout && actual.environment === expected.environment &&
    actual.host === expected.host && actual.sha === expected.sha && actual.tree === expected.tree && actual.manifest === expected.manifest &&
    exactImages(actual.images, expected.images);
}

export function freshOperations(at: number, now: number, maxAgeMs: number) {
  return Number.isSafeInteger(at) && at > 0 && Number.isSafeInteger(now) && Number.isSafeInteger(maxAgeMs) &&
    maxAgeMs > 0 && at <= now && now - at <= maxAgeMs;
}
