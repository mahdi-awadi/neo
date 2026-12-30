// Shared transport for the operator's Workspace. Only PortfolioRoadmap is editable.
// A release target records intent. No field grants approval or changes a deployment.
import type { TaskDelivery } from "./delivery-status";
import type { DeliverySpecialist } from "./delivery-specialists";
import type { OrderSize } from "./order-size";
import type { PlanState } from "./plans";
import type { WORK_KINDS } from "./verdict";

export type PortfolioStage = "unplanned" | "idea" | "planning" | "build" | "qa" | "release" | "operations" | "paused" | "retired";
export type PortfolioKind = typeof WORK_KINDS[number];
export interface PortfolioMilestone {
  id: string;
  title: string;
  release?: string;
  due?: string; // calendar date YYYY-MM-DD, inclusive UTC
}
export interface PortfolioEpic {
  id: string;
  milestoneId: string;
  title: string;
}
export interface PortfolioTask {
  id: string;
  epicId: string;
  title: string;
  owner: string; // accountable person or team
  priority: "high" | "normal" | "low";
  workKind: PortfolioKind;
  specialist?: DeliverySpecialist;
  requestedSize?: OrderSize;
  due?: string;
  blocker?: string;
  dependsOn: string[];
  criteria: string[];
}
export interface PortfolioRoadmap {
  stage: PortfolioStage;
  milestones: PortfolioMilestone[];
  epics: PortfolioEpic[];
  tasks: PortfolioTask[];
}

export type PortfolioState = "ready" | "blocked" | "queued" | "running" | "waiting" | "failed" | "unverified" | "verified";
export type PortfolioRisk = "none" | "soon" | "overdue";
export type PortfolioReason = "dependency" | "blocker" | "paused" | "plan" | "approval" | "acceptance" | "decision" | "retry" | "cancelled" | "failed" | "unverified" | "down" | "unavailable";
export interface PortfolioNext {
  taskId?: string;
  action: "plan" | "delegate" | "review" | "unblock" | "monitor" | "none";
  owner: "operator" | "engine" | "specialist" | "assignee" | "sweep" | "none";
  reason?: PortfolioReason;
  due?: string;
  risk: PortfolioRisk;
}
export interface PortfolioItem extends PortfolioNext {
  taskId: string;
  state: PortfolioState;
  canDelegate: boolean;
  todoId?: number;
  planId?: number;
  planState?: PlanState | "stale";
  verificationId?: number;
  checkedRevision?: string;
  delivery?: TaskDelivery;
  followUpAt?: number;
}
export interface PortfolioRow {
  project: string;
  stamp: string;
  revision: number;
  roadmap: PortfolioRoadmap;
  items: PortfolioItem[];
  next: PortfolioNext;
}
export interface PortfolioReport {
  since: number;
  at: number;
  rows: Array<{
    project: string;
    verified: number;
    failed: number;
    unverified: number;
    blocked: number;
    atRisk: number;
  }>;
}
export interface PortfolioView {
  rows: PortfolioRow[];
  daily: PortfolioReport;
  weekly: PortfolioReport;
  partial: boolean;
}
export type PortfolioCommand = {
  project: string;
  environment: "dev";
  stamp: string;
  revision: number;
} & (
  | {kind: "save"; roadmap: PortfolioRoadmap}
  | {kind: "delegate"; taskId: string}
);

export const PORTFOLIO_LIMITS = {
  milestones: 16, epics: 32, tasks: 64, dependencies: 16, criteria: 10,
  title: 160, owner: 80, release: 80, blocker: 300, criterion: 300,
} as const;
