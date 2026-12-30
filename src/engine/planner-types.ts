export type PlannerProjectScope = { kind: "project"; project: string; stamp: string; environment: "dev" };
export type PlannerScope = { kind: "company" } | PlannerProjectScope;
export type PlannerMoney = { currency: string; minor: number; exponent: number };
export type PlannerPeriod = { start: string; end: string };

export type PlannerObligationKind = "reminder" | "server-renewal" | "domain-renewal" | "subscription-renewal" | "payable" | "receivable";
export type PlannerObligation = {
  id: string;
  scope: PlannerScope;
  revision: number;
  kind: PlannerObligationKind;
  title: string;
  due: string;
  followup: string;
  money?: PlannerMoney;
  resource?: string;
};
export type PlannerNotice = {
  id: string;
  obligationId: string;
  scope: PlannerScope;
  revision: number;
  date: string;
  createdAt: number;
};
export type PlannerFactKind = "infrastructure-cost" | "realized-revenue" | "outstanding-payable" | "outstanding-receivable" | "alternative-quote";
export type PlannerFact = {
  id: string;
  scope: PlannerScope;
  revision: number;
  kind: PlannerFactKind;
  money: PlannerMoney;
  fees?: PlannerMoney;
  sourceId: string;
  sourceLine: string;
  resource?: string;
  observed: string;
  effective: string;
  period?: PlannerPeriod;
  digest: string;
  confirmedAt?: number;
  replaces?: string;
};
export type PlannerConfirmedFact = PlannerFact & { confirmedAt: number };
export type PlannerInterval = { id: string; scope: PlannerProjectScope; sourceId: string; start: number; end: number };
export type PlannerFacts = { money: PlannerConfirmedFact[]; intervals: PlannerInterval[]; since: number; partial: boolean };

export type PlannerContext = { now: number; scopes: readonly PlannerProjectScope[]; partial?: boolean };
export type PlannerItem = {
  id: string;
  title: string;
  due: string;
  kind: "reminder" | "payable" | "receivable";
  cents: number | null;
  currency: string | null;
};
export type PlannerView<Dashboard = unknown> = {
  items: PlannerItem[];
  totals: Record<string, { payable: number; receivable: number }>;
  today: string;
  scopes: PlannerScope[];
  currencies: Record<string, number>;
  followupsEnabled: boolean;
  obligations: PlannerObligation[];
  notices: PlannerNotice[];
  financial: PlannerFact[];
  intervals: PlannerInterval[];
  factsSince: number;
  partial: boolean;
  dashboard?: Dashboard;
};
