/**
 * PR domain types (ADR-0097, spec §3.1). A pure leaf: type-only imports, no logic.
 * Used by the link sync, the round core, the dependency core, the ledger and the metrics.
 */
import type { Provider } from "../types";

export type PrLinkState = "open" | "paused" | "merged" | "closed" | "forgotten";
export type PrOrigin = "agent" | "adopted";
export interface PrLink {
  id: number;
  /** owner/name */
  repo: string;
  number: number;
  project: string;
  folder: string;
  origin: PrOrigin;
  title: string;
  url: string;
  headBranch: string;
  baseBranch: string;
  headSha?: string;
  todoId?: number;
  orderId?: string;
  sdkSessionId?: string;
  sdkProvider?: Provider;
  threadId?: number;
  state: PrLinkState;
  pausedReason?: "operator" | "max_rounds";
  rounds: number;
  /** The newest round that got a todo (durable: a pruned todo never makes a round run again). */
  deliveredRound: number;
  /** `rounds` at the last resume: `maxRounds` counts the rounds since then. */
  roundsBase: number;
  /** The verdict of the newest round's todo (spec §5.6); absent until a round ends. */
  lastRoundVerdict?: string;
  createdAt: number;
  updatedAt: number;
  mergedAt?: number;
  closedAt?: number;
  mergeSha?: string;
  noticeClaimedAt?: number;
  noticeSentAt?: number;
}
/** An order that made commits (spec §4.2): its end HEAD, owner facts and where it ran. `project` is the todo's
 *  project, or "" for an order with no todo (an operator turn): the caller then matches `folder`. */
export interface OwnerCandidate {
  orderId: string;
  todoId?: number;
  sdkSessionId?: string;
  sdkProvider?: Provider;
  threadId?: number;
  project: string;
  folder: string;
  headSha: string;
  at: number;
  /** The order's start commit and start time (ms): its own commits are `baseSha..headSha` made after `startedAt`. */
  baseSha: string;
  startedAt: number;
}
export type PrEventKind = "ci" | "review" | "review_comment" | "comment";
export type PrEventState = "new" | "queued" | "withheld" | "skipped";
export interface PrEvent {
  linkId: number;
  key: string;
  kind: PrEventKind;
  headSha?: string;
  author?: string;
  association?: string;
  state: PrEventState;
  reason?: "stale" | "unpushed" | "observe" | "author" | "paused";
  round?: number;
  seenAt: number;
}
export type CheckState =
  | "pending" | "success" | "failure" | "neutral" | "skipped" | "cancelled" | "action_required" | "other";
export interface CheckFact {
  name: string;
  workflow?: string;
  state: CheckState;
  conclusion?: string;
  url?: string;
  runId?: string;
  jobId?: string;
  completedAt?: string;
}
export interface PrFacts {
  repo: string;
  number: number;
  title: string;
  url: string;
  isDraft: boolean;
  isFork: boolean;
  author: { login: string; isBot: boolean };
  headBranch: string;
  headSha: string;
  baseBranch: string;
  labels: string[];
  checks: CheckFact[];
  mergeable?: string;
  reviewDecision?: string;
  createdAt: string;
  updatedAt: string;
}
export interface PrEnd {
  state: "OPEN" | "MERGED" | "CLOSED";
  mergedAt?: string;
  closedAt?: string;
  mergeSha?: string;
}
export type DepTitle =
  | { kind: "single"; name: string; from: string; to: string; dir?: string }
  | { kind: "multi"; names: string[]; dir?: string }
  | { kind: "group"; group: string; count?: number; dir?: string }
  | { kind: "unknown" };
export type Jump = "major" | "minor" | "patch" | "unknown";
export interface DepPr {
  project: string;
  folder: string;
  number: number;
  url: string;
  title: DepTitle;
  jump: Jump;
  ecosystem?: string;
  base: string;
  ci: "success" | "failure" | "pending" | "none";
  mergeable?: string;
  ageDays: number;
  fixesAlert?: { number: number; severity: string };
}
export interface DepGroup {
  project: string;
  folder: string;
  base: string;
  prs: DepPr[];
}
export type DepChoice = "test_minor" | "test_all" | "security" | "handled" | "later";
