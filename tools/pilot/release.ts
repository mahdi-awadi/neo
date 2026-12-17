// N44. Evaluate recorded evidence only. No deployment, publication, account or billing APIs.
import type { Kind } from "./events";
import { requireFact } from "./private";
import type { Provider } from "./review";

type Post = Kind<"health" | "authorize" | "invoice" | "revert">;
const MAX_AGE = 300_000;
export function fresh(stamp: string, at: number) {
  const age = at - Date.parse(stamp);
  return age >= 0 && age <= MAX_AGE;
}
function month(period: string) {
  const start = Date.parse(period + "-01T00:00:00Z");
  const end = new Date(start);
  end.setUTCMonth(end.getUTCMonth() + 1);
  return { start, end: +end };
}

export class ReleaseReview {
  grant?: Kind<"authorize">;
  expansion?: Kind<"authorize">;
  health?: Kind<"health">;
  started?: number;
  private readonly bills = new Map<Provider, Kind<"invoice">>();
  private readonly grants = new Set<string>();
  private readonly proofs = new Set<string>();
  private reverted = false;

  constructor(private readonly scope: Kind<"consent">, private readonly used: Set<Provider>) {}

  draft(now: number) {
    const g = this.grant;
    const ready = this.status(now);
    requireFact(ready.decision !== "revert" && ready.decision !== "expand", "Review the recorded rollout decision.");
    const route = this.scope.routes.find(r => this.used.has(r.provider) && !this.bills.has(r.provider));
    if (this.started !== undefined && route) {
      const blank = () => ({ period: "", proof: "", totalUsd: null, verified: null });
      return { type: "invoice", provider: route.provider, account: route.account, direct: blank(), neo: blank(), workload: "", extraUsd: null };
    }
    if (g && Date.parse(g.validUntil) > now && !ready.freshHealth)
      return { type: "health", ref: g.ref, target: g.target, revision: "", observedAt: "", evidence: "", errors: null,
        latencyMs: null, backlog: null, availablePct: null };
    return { type: "authorize", action: ready.decision === "review" ? "expand" : "canary",
      operator: this.scope.operator, ref: "", approvedAt: "", validUntil: "", target: g?.target ?? "",
      revision: g?.revision ?? "", maxLatencyMs: g?.maxLatencyMs ?? null, maxBacklog: g?.maxBacklog ?? null, budgetUsd: g?.budgetUsd ?? null };
  }

  status(now: number) {
    const bills = [...this.bills.values()];
    const complete = bills.length === this.used.size && this.used.size > 0;
    const comparable = complete && bills.every(b => b.direct.verified > 0 && b.neo.verified >= b.direct.verified);
    const paid = bills.reduce((n, b) => n + b.neo.totalUsd, 0);
    const before = bills.reduce((n, b) => n + b.direct.totalUsd, 0);
    const budget = this.grant?.budgetUsd;
    const unsafe = this.reverted || bills.some(b => b.extraUsd > 0) || (budget !== undefined && paid > budget)
      || (complete && !comparable);
    const current = this.grant && this.health && Date.parse(this.grant.validUntil) > now && fresh(this.health.observedAt, now);
    const expand = this.expansion && Date.parse(this.expansion.validUntil) > now;
    return {
      decision: unsafe ? "revert" : !(current && complete) ? "pending" : expand ? "expand" : "review",
      billingComplete: complete, freshHealth: !!current,
      cashSavingsUsd: !unsafe && comparable && before > paid ? Number((before - paid).toFixed(6)) : null,
    };
  }

  apply(e: Post, at: number) {
    if (e.type === "revert") {
      requireFact(e.operator === this.scope.operator && (e.ref === this.grant?.ref || e.ref === this.expansion?.ref), "Reference the current grant.");
      this.reverted = true;
      return;
    }
    requireFact(this.status(at).decision !== "revert", "Expansion halted. Review the recovery plan.");
    if (e.type === "authorize") {
      requireFact(e.operator === this.scope.operator && fresh(e.approvedAt, at) && Date.parse(e.validUntil) > at
        && !this.grants.has(e.ref), "A fresh, unique approval is required.");
      this.grants.add(e.ref);
      if (this.grant) {
        requireFact(e.target === this.grant.target && e.revision === this.grant.revision
          && e.maxLatencyMs === this.grant.maxLatencyMs && e.maxBacklog === this.grant.maxBacklog
          && e.budgetUsd === this.grant.budgetUsd, "A different target, revision or budget requires separate evidence.");
      }
      if (e.action === "expand") {
        requireFact(this.status(at).decision === "review" && this.health
          && Date.parse(e.approvedAt) >= Date.parse(this.health.observedAt), "Review fresh canary and billing evidence first.");
        this.expansion = e;
      } else {
        this.grant = e;
        this.expansion = this.health = undefined;
      }
      return;
    }
    const g = this.grant;
    requireFact(g, "Record authorization for this exact canary first.");
    if (e.type === "health") {
      requireFact(e.ref === g.ref && e.target === g.target && !this.proofs.has(e.evidence) && fresh(e.observedAt, at)
        && Date.parse(e.observedAt) >= Date.parse(g.approvedAt) && at < Date.parse(g.validUntil), "Missing fresh canary evidence.");
      this.proofs.add(e.evidence);
      this.health = e;
      this.started ??= Date.parse(e.observedAt);
      this.reverted = e.revision !== g.revision || e.errors > 0 || e.latencyMs > g.maxLatencyMs
        || e.backlog > g.maxBacklog || e.availablePct <= this.scope.reservePct;
      return;
    }
    const first = this.bills.values().next().value;
    const before = month(e.direct.period), after = month(e.neo.period);
    requireFact(this.started !== undefined && before.end <= this.started && after.start >= this.started && after.end <= at
      && (!first || first.direct.period === e.direct.period && first.neo.period === e.neo.period && first.workload === e.workload),
      "Use matching, complete billing months before and after the canary.");
    requireFact(this.used.has(e.provider) && this.scope.routes.some(r => r.provider === e.provider && e.account === r.account)
      && !this.bills.has(e.provider) && e.direct.proof !== e.neo.proof && !this.proofs.has(e.direct.proof)
      && !this.proofs.has(e.neo.proof), "Use distinct proofs for each in-scope account.");
    this.bills.set(e.provider, e);
    this.proofs.add(e.direct.proof);
    this.proofs.add(e.neo.proof);
  }
}
