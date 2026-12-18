// N44. Evaluate recorded evidence only. No deployment, publication, account or billing APIs.
import { micros, USD_SCALE, type Kind } from "./events";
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
  private billingCompletedAt?: number;
  private reconfirmed = false;
  private readonly grants = new Set<string>();
  private readonly proofs = new Set<string>();
  private reverted = false;

  constructor(private readonly scope: Kind<"consent">, private readonly used: Set<Provider>, pilotProofs: Iterable<string> = []) {
    for (const proof of pilotProofs) this.proofs.add(proof.toLowerCase());
  }

  private recordProofs(...references: string[]) {
    const keys = new Set(references.map(ref => ref.toLowerCase()));
    requireFact(keys.size === references.length && [...keys].every(key => !this.proofs.has(key)),
      "Use a distinct proof for each trial, reconciliation, health reading and invoice.");
    for (const key of keys) this.proofs.add(key);
  }

  draft(now: number) {
    const g = this.grant;
    const ready = this.status(now);
    requireFact(ready.decision !== "revert" && ready.decision !== "expand", "Review the recorded rollout decision.");
    const route = this.scope.routes.find(r => this.used.has(r.provider) && !this.bills.has(r.provider));
    if (this.started !== undefined && route) {
      const blank = () => ({ period: "", proof: "", totalUsd: null, verified: null });
      return { type: "invoice", provider: route.provider, account: route.account, direct: blank(), neo: blank(), workload: "", extraUsd: null };
    }
    if (g && Date.parse(g.validUntil) > now && !ready.freshHealth && (!ready.billingComplete || this.reconfirmed))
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
    const paid = bills.reduce((n, b) => n + micros(b.neo.totalUsd), 0);
    const before = bills.reduce((n, b) => n + micros(b.direct.totalUsd), 0);
    const budget = this.grant?.budgetUsd;
    const unsafe = this.reverted || bills.some(b => b.extraUsd > 0) || (budget !== undefined && paid > micros(budget))
      || (complete && !comparable);
    const current = this.grant && this.health && Date.parse(this.grant.validUntil) > now && fresh(this.health.observedAt, now);
    const expand = this.expansion && Date.parse(this.expansion.validUntil) > now;
    return {
      decision: unsafe ? "revert" : !(current && complete && this.reconfirmed) ? "pending" : expand ? "expand" : "review",
      billingComplete: complete, freshHealth: !!current,
      cashSavingsUsd: !unsafe && comparable && before > paid ? (before - paid) / USD_SCALE : null,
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
        requireFact(this.billingCompletedAt === undefined || Date.parse(e.approvedAt) >= this.billingCompletedAt,
          "Reconfirm the canary after reviewing the final invoice.");
        this.reconfirmed = this.billingCompletedAt !== undefined;
        this.grant = e;
        this.expansion = this.health = undefined;
      }
      this.grants.add(e.ref);
      return;
    }
    const g = this.grant;
    requireFact(g, "Record authorization for this exact canary first.");
    if (e.type === "health") {
      requireFact(e.ref === g.ref && e.target === g.target && fresh(e.observedAt, at)
        && Date.parse(e.observedAt) >= Date.parse(g.approvedAt) && at < Date.parse(g.validUntil), "Missing fresh canary evidence.");
      this.recordProofs(e.evidence);
      // A new reading cannot revive an expansion after monitoring went stale.
      if (this.health && !fresh(this.health.observedAt, at)) this.expansion = undefined;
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
    const route = this.scope.routes.find(r => r.provider === e.provider);
    requireFact(this.used.has(e.provider) && route?.account === e.account && !this.bills.has(e.provider),
      "Use one invoice comparison per in-scope account.");
    this.recordProofs(e.direct.proof, e.neo.proof);
    this.bills.set(e.provider, e);
    if (this.bills.size === this.used.size) this.billingCompletedAt = at;
  }
}
