// The companion wire format intentionally has no place for account tokens, paths,
// raw logs, arbitrary actions or deployment scopes. Times are Unix milliseconds.
export interface MobileProject {
  name: string;
  health: "ok" | "attention" | "down" | "unknown";
  revision?: string;
  queued: number;
  passed: number;
  failed: number;
  clients: string[];
}
export interface MobileDecision { id: string; question: string; options: string[]; stamp: string }
export interface MobileDiff {
  base: string;
  files: number;
  added: number;
  removed: number;
  binary: number;
}
export interface MobileEvidence {
  target: "dev";
  result: "pass" | "fail" | "blocked" | "unavailable";
  failedChecks: string[];
  verification?: number;
  checkedAt?: number;
  diff?: MobileDiff;
}
export interface MobileView { v: 2; evidence: MobileEvidence; project: MobileProject; decisions: MobileDecision[]; expiresAt: number }
export interface Paired { token: string; expiresAt: number }
export interface Challenge {
  challenge: string;
  id: string;
  stamp: string;
  option: number;
  scope: "answer";
  evidence: MobileEvidence;
  expiresAt: number;
  project: string;
  revision: string;
  question: string;
  answer: string;
  failed: number;
}
