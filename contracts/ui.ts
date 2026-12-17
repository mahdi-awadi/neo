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
export interface MobileView { v: 1; project: MobileProject; decisions: MobileDecision[]; expiresAt: number }
export interface Paired { token: string; expiresAt: number }
export interface Challenge {
  challenge: string;
  expiresAt: number;
  project: string;
  revision?: string;
  question: string;
  answer: string;
  failed: number;
}
