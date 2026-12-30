// N13–16 and N44. Operator-owned stopwatch and evidence journal. Never opens
// projects, launches workers, changes accounts or performs a downstream action.
import { pilotSnapshot } from "../../src/engine/pilot-summary";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { z } from "zod";
import { soloDeniedKeys } from "../../src/engine/solo-worker";
import { assessPilot, type Pair, type Pilot, type Provider, type Size } from "./review";
import { inputs, parseEvent, type Event, type Kind } from "./events";
import { digest, fail, locked, privateDir, readPrivate, requireFact, savePrivate, savePrivateText } from "./private";
import { fresh, ReleaseReview } from "./release";

export type Journal = Array<{ at: number; event: Event; hash: string }>;
const providers: Provider[] = ["subscription", "codex"];
const arms = ["direct", "neo"] as const;
const forbiddenEnv = new Set([...soloDeniedKeys(), "AZURE_OPENAI_API_KEY", "GOOGLE_API_KEY"]);
const legacyAuthorization = inputs.authorize.omit({ estimate:true });
const seal = (previous: string, at: number, event: Event | z.infer<typeof legacyAuthorization>) => digest(JSON.stringify([previous, at, event]));
type Running = { begin: Kind<"begin">; at: number; active: number; since?: number };
type Task = { plan: Kind<"plan">; pair: Pair; tokens: Partial<Record<typeof arms[number], number | null>> };

class Trial {
  scope?: Kind<"consent">;
  decision?: Kind<"decision">;
  release?: ReleaseReview;
  private readonly tasks = new Map<string, Task>();
  private readonly proofs = new Set<string>();
  private readonly copies = new Set<string>();
  private readonly priorScopes = new Set<string>();
  private readonly reconciled = new Set<Provider>();
  private running?: Running;
  private stopped?: string;
  private interruptions = 0;

  private consent(e: Kind<"consent">, at: number) {
    const previous = this.scope;
    const size = previous ? previous.projects.length === 1 ? 3 : 10 : 1;
    requireFact(e.projects.length === size && (!previous || this.decision?.nextScope === e.ref && this.decision.choice === "proceed")
      && !this.priorScopes.has(e.ref), "Obtain separate consent for each cumulative cohort in order.");
    requireFact(Date.parse(e.approvedAt) <= at && at < Date.parse(e.validUntil)
      && e.projects.every((p, i) => p.alias === "P" + String(i + 1).padStart(2, "0"))
      && new Set(e.projects.map(p => p.repo)).size === size && new Set(e.projects.map(p => p.checkout)).size === size,
      "Check the consent dates and distinct dev project identities.");
    requireFact(!previous || previous.operator === e.operator && previous.projects.every((p, i) =>
      p.repo === e.projects[i]!.repo && p.checkout === e.projects[i]!.checkout) &&
      previous.routes.every(r => e.routes.some(x => x.provider === r.provider && x.account === r.account)),
      "Earlier approved projects and accounts must stay the same.");
    const coverage = [...e.routes, ...e.skipped];
    requireFact(providers.every(p => coverage.filter(r => r.provider === p).length === 1)
      && e.routes.every(r => Date.parse(r.checkedAt) <= at && Date.parse(r.validUntil) > at),
      "Check each route or record why it was skipped.");
    this.scope = e;
    this.priorScopes.add(e.ref);
    this.decision = undefined;
  }

  private begin(e: Kind<"begin">, at: number, scope: Kind<"consent">) {
    const t = this.tasks.get(e.task);
    requireFact(t && t.plan.project === e.project && t.plan.account === e.account && t.plan.provider === e.provider
      && t.plan.model === e.model && t.plan.baseline === e.baseline && t.plan.contract === e.contract,
      "The run must match its preselected project, provider, commit, model and checks.");
    const other = e.arm === "neo" ? "direct" : "neo";
    requireFact(!t.pair[e.arm].evidence && (e.arm === t.pair.first || t.pair[other].evidence)
      && !this.copies.has(e.copy.toLowerCase()), "Start the expected arm in a new isolated copy.");
    requireFact(e.operator === scope.operator && fresh(e.checkedAt, at) && e.availablePct > scope.reservePct
      && scope.routes.some(r => r.provider === e.provider && r.account === e.account && at < Date.parse(r.validUntil)),
      "Recheck operator, entitlement and available headroom immediately before this arm.");
    this.running = { at, active: 0, since: at, begin: e };
    this.copies.add(e.copy.toLowerCase());
  }

  private end(e: Kind<"end">, at: number) {
    const r = this.running;
    requireFact(r && at > r.at && e.arm === r.begin.arm && e.project === r.begin.project && e.task === r.begin.task,
      "End the running arm and record positive elapsed time.");
    const t = this.tasks.get(e.task)!;
    const active = r.active + (r.since === undefined ? 0 : at - r.since);
    if (e.answerProject !== undefined && e.answerProject !== e.project) this.stopped = "crossed-answer";
    if (t.plan.scenario === "question" && !e.answerProject) this.stopped = "answer_unverified";
    if (!this.stopped && !e.extraUsd && !e.incidents)
      requireFact(!this.proofs.has(e.evidence.toLowerCase()), "Use separate evidence for each arm.");
    this.proofs.add(e.evidence.toLowerCase());
    t.pair[e.arm] = {
      baseline: r.begin.baseline, model: r.begin.model, contract: r.begin.contract, verified: e.verified,
      activeMinutes: active / 60_000, elapsedMinutes: (at - r.at) / 60_000,
      extraUsd: e.extraUsd, incidents: e.incidents, evidence: e.evidence,
    };
    t.tokens[e.arm] = e.tokens;
    this.running = undefined;
    if (e.extraUsd || e.incidents) this.stopped = e.extraUsd ? "extra_spend" : "safety_incident";
  }

  archiveRelease() {
    requireFact(this.release && !this.stopped, "Unexpected historical release authorization.");
    this.stopped = "legacy_release_costs_missing";
  }

  apply(e: Event, at: number) {
    requireFact(!this.stopped, "This trial is stopped. Keep its evidence and start a new approved trial.");
    if (e.type === "stop") { this.stopped = e.reason; return; }
    if (this.release) {
      requireFact(e.type === "authorize" || e.type === "health" || e.type === "invoice" || e.type === "operating" || e.type === "revert",
        "Trial closed. Only release evidence can be recorded.");
      this.release.apply(e, at);
      return;
    }
    if (e.type === "consent") { this.consent(e, at); return; }
    const s = this.scope;
    requireFact(s, "Record the approved scope first.");
    if (e.type === "end") {
      this.end(e, at);
      if (!this.current(at)) this.stopped = "scope_expired_during_arm";
      return;
    }
    if (e.type === "pause") {
      requireFact(this.running?.since !== undefined, "Nothing is timing active work.");
      this.running.active += at - this.running.since;
      this.running.since = undefined;
      this.interruptions++;
      return;
    }
    requireFact(this.current(at) && !this.decision, "Approval missing or expired, or this stage is closed.");
    if (e.type === "resume") {
      requireFact(this.running && this.running.since === undefined, "Pause an active arm first.");
      this.running.since = at;
      return;
    }
    requireFact(!this.running, "Only one arm can run. End it first.");
    if (e.type === "plan") {
      requireFact(!this.reconciled.size && s.projects.some(p => p.alias === e.project)
        && s.routes.some(r => r.provider === e.provider && r.account === e.account), "Check the project and account in scope.");
      requireFact(this.tasks.size < 100 && ![...this.tasks.keys()].some(t => t.toLowerCase() === e.task.toLowerCase()),
        "Use a fresh task ID, up to 100 tasks per trial.");
      const index = s.projects.findIndex(p => p.alias === e.project) + [...this.tasks.values()].filter(t => t.plan.project === e.project).length;
      this.tasks.set(e.task, { plan: e, pair: {
        project: e.project, task: e.task, timingSource: e.timingSource ?? "unknown", first: index % 2 ? "neo" : "direct", provider: e.provider, direct: {}, neo: {},
      }, tokens: {} });
      return;
    }
    if (e.type === "begin") { this.begin(e, at, s); return; }
    if (e.type === "reconcile") {
      requireFact(s.projects.length === 10 && s.ref === e.scope && s.routes.some(r => r.provider === e.provider && r.account === e.account)
        && !this.reconciled.has(e.provider) && !this.proofs.has(e.proof.toLowerCase()), "Use one fresh account proof per provider.");
      if (e.extraUsd) this.stopped = "invoice_extra_spend";
      else requireFact(this.summary(at).decision === "review", "Complete the paired observations before reconciling.");
      this.reconciled.add(e.provider);
      this.proofs.add(e.proof.toLowerCase());
      return;
    }
    requireFact(e.type === "decision" && e.scope === s.ref && e.operator === s.operator && !this.priorScopes.has(e.nextScope),
      "Use a separate decision bound to this stage and a new scope.");
    if (e.choice === "hold") { this.stopped = "operator_hold"; return; }
    requireFact(this.status(at).decision === "review", "Resolve the evidence gaps before proceeding.");
    this.decision = e;
    if (s.projects.length === 10) this.release = new ReleaseReview(s, this.used(), this.proofs);
  }

  private current(at: number) {
    return this.scope && at < Date.parse(this.scope.validUntil) && this.scope.routes.every(r => at < Date.parse(r.validUntil));
  }
  private used() { return new Set([...this.tasks.values()].map(t => t.plan.provider)); }
  /** Pre-fill only facts already supplied. The operator must enter every new
   * consent, entitlement, measurement and decision. No real observation defaults. */
  draft(now: number) {
    requireFact(!this.stopped, "The trial has stopped.");
    const s = this.scope;
    if (this.release) return this.release.draft(now);
    if (!s || this.decision) {
      const count = !s ? 1 : s.projects.length === 1 ? 3 : 10;
      return {
        type: "consent", ref: this.decision?.nextScope ?? "", operator: s?.operator ?? "",
        approvedAt: "", validUntil: "", environment: "dev", ownWork: null, isolatedCopies: null, reservePct: null,
        projects: Array.from({ length: count }, (_, i) => s?.projects[i] ??
          { alias: "P" + String(i + 1).padStart(2, "0"), repo: "", checkout: "" }),
        routes: (s?.routes ?? [{ provider: "", account: "" }]).map(({ provider, account }) =>
          ({ provider, account, proof: "", checkedAt: "", validUntil: "", entitlement: "", paidRoutesOff: null })),
        skipped: s?.skipped ?? [{ provider: "", reason: "" }],
      };
    }
    if (this.running) {
      const { task, project, arm } = this.running.begin;
      return { type: "end", task, project, arm, verified: null, evidence: "", incidents: null, extraUsd: null, tokens: null,
        ...(this.tasks.get(task)?.plan.scenario === "question" && { answerProject: "" }) };
    }
    requireFact(this.current(now), "Consent or route expired.");
    const tasks = [...this.tasks.values()];
    const next = tasks.find(t => !t.pair.direct.evidence || !t.pair.neo.evidence);
    if (next) {
      const { scenario: _scenario, timingSource: _source, ...match } = next.plan;
      const first = next.pair.first;
      const arm = !next.pair[first].evidence ? first : first === "neo" ? "direct" : "neo";
      return { ...match, type: "begin", arm, operator: s.operator, copy: "", checkedAt: "", availablePct: null, otherArmHidden: null };
    }
    const status = this.status(now);
    if (status.decision === "review" || status.decision === "hold")
      return { type: "decision", operator: s.operator, scope: s.ref, choice: "", review: "", nextScope: "" };
    const r = s.routes.find(x => !this.reconciled.has(x.provider) && this.used().has(x.provider));
    if (r && status.reasons.length === 1 && status.reasons[0] === "invoice_review_required")
      return { type: "reconcile", provider: r.provider, account: r.account, scope: s.ref, proof: "", extraUsd: null };
    const project = s.projects.find(p => tasks.filter(t => t.plan.project === p.alias).length < 3)?.alias;
    return { type: "plan", project: project ?? "", task: "", provider: s.routes[0]!.provider, account: s.routes[0]!.account,
      scenario: "", timingSource: "unknown", model: "", baseline: "", contract: "" };
  }
  worksheet() {
    const rows = ["pair,project,provider,scenario,first,directActiveMin,neoActiveMin,directElapsedMin,neoElapsedMin,directVerified,neoVerified,directTokens,neoTokens,directExtraUsd,neoExtraUsd,directIncidents,neoIncidents,timingSource"];
    for (const {pair,plan,tokens} of this.tasks.values()) {
      const a = pair.direct, b = pair.neo;
      if (!a.evidence || !b.evidence) continue;
      // Only enums, generated P01–P10 aliases, numbers and booleans. Never export
      // free text to a spreadsheet or disclose an unfinished arm to its peer.
      rows.push([rows.length,plan.project,plan.provider,plan.scenario,pair.first,
        pair.timingSource === "human" ? a.activeMinutes : null, pair.timingSource === "human" ? b.activeMinutes : null,
        a.elapsedMinutes,b.elapsedMinutes,a.verified,b.verified,
        tokens.direct,tokens.neo,a.extraUsd,b.extraUsd,a.incidents,b.incidents,pair.timingSource].join(","));
    }
    return rows.join("\r\n") + "\r\n";
  }
  private summary(now: number) {
    const s = this.scope!;
    const pilot: Pilot = {
      size: s.projects.length as Size, pairs: [...this.tasks.values()].map(t => t.pair),
      scope: { environment: s.environment, ownWork: true, isolatedCopies: true, paidRoutesOff: true, reservePct: s.reservePct,
        providers: s.routes.map(r => r.provider), approvalRef: s.ref, validUntil: s.validUntil },
    };
    return assessPilot(pilot, now);
  }

  status(now: number) {
    const s = this.scope;
    if (!s) return { decision: this.stopped ? "hold" : "pending", pairs: 0, reasons: [this.stopped ?? "scope_missing"],
      release: { decision: "pending", cashSavingsUsd: null } };
    const tasks = [...this.tasks.values()];
    const metrics = this.summary(this.decision ? Date.parse(s.approvedAt) : now);
    const reasons = [...metrics.reasons];
    const hold = !!this.stopped || metrics.decision === "hold" || !this.decision && !this.current(now);
    if (this.stopped) reasons.push(this.stopped);
    if (!this.decision && !this.current(now)) reasons.push("route_or_consent_expired");
    if (s.projects.length >= 3) for (const scenario of ["failed-build", "question", "handoff"]) {
      if (!tasks.some(t => t.plan.scenario === scenario)) reasons.push("missing_" + scenario);
    }
    if (s.projects.length === 10 && [...this.used()].some(p => !this.reconciled.has(p))) reasons.push("invoice_review_required");
    const quota = Object.fromEntries(providers.map(p => [p, Object.fromEntries(arms.map(a => {
      const values = tasks.filter(t => t.plan.provider === p && t.pair.direct.evidence && t.pair.neo.evidence).map(t => t.tokens[a]);
      return [a, values.length && values.every(v => v != null) ? values.reduce<number>((n, v) => n + v!, 0) : null];
    }))]));
    const next = tasks.find(t => !t.pair.direct.evidence || !t.pair.neo.evidence);
    const first = next?.pair.first;
    return {
      ...metrics, reasons, quota, size: s.projects.length, interruptions: this.interruptions,
      skippedProviders: s.skipped.map(r => r.provider), running: !!this.running, paused: !!this.running && this.running.since === undefined,
      nextArm: !next || !first || this.running || hold ? null : !next.pair[first].evidence ? first : first === "neo" ? "direct" : "neo",
      decision: hold ? "hold" : this.decision ? "proceed" : reasons.length ? "pending" : "review",
      release: this.stopped ? { decision: "revert", cashSavingsUsd: null } : this.release?.status(now) ?? { decision: "pending", cashSavingsUsd: null },
    };
  }
}

function replay(journal: Journal, now: number) {
  requireFact(Array.isArray(journal) && journal.length <= 5000, "Invalid journal length.");
  let previous = "", last = 0;
  const trial = new Trial();
  let archived = false;
  for (const row of journal) {
    // Pre-inventory release rows remain readable only. Validate their original
    // seals without inventing costs or applying any later release decisions.
    const parsed = row.event?.type === "authorize" && !Object.hasOwn(row.event, "estimate")
      ? { legacy: true, event: legacyAuthorization.parse(row.event) } as const
      : { legacy: false, event: parseEvent(row.event) } as const;
    const { legacy, event } = parsed;
    requireFact(Number.isSafeInteger(row.at) && row.at >= last && row.at <= now
      && row.hash === seal(previous, row.at, event), "Clock or journal integrity check failed.");
    if (legacy) {
      if (!archived) trial.archiveRelease();
      archived = true;
    } else if (archived) {
      requireFact(["health", "invoice", "revert", "stop"].includes(event.type), "Unexpected event in archived release.");
    } else trial.apply(event, row.at);
    previous = row.hash;
    last = row.at;
  }
  return trial;
}
export function comparisonSheet(journal: Journal, now: number) { return replay(journal, now).worksheet(); }
export function report(journal: Journal, now: number) { return replay(journal, now).status(now); }

export function record(journal: Journal, raw: unknown, at: number, env: string[] = []): Journal {
  const e = parseEvent(raw);
  if (e.type === "begin" || e.type === "resume") requireFact(!env.some(k => forbiddenEnv.has(k)),
    "An API credential variable is present. Use a clean subscription-only shell.");
  requireFact(journal.length < 5000, "Journal event limit reached.");
  replay(journal, at).apply(e, at);
  return [...journal, { at, event: e, hash: seal(journal.at(-1)?.hash ?? "", at, e) }];
}

if (import.meta.main) {
  try {
    const [action, path, input] = process.argv.slice(2);
    if (action === "schema") {
      console.log(JSON.stringify(z.toJSONSchema(inputs[path as keyof typeof inputs]), null, 2));
    } else {
      requireFact(path && ["init", "status", "sheet", "snapshot", "draft", "record", "pause", "resume", "stop"].includes(action!),
        "Use init DIR, status DIR, sheet DIR, snapshot DIR, draft DIR, record DIR [EVENT.json], pause DIR REASON, resume DIR, stop DIR REASON or schema TYPE.");
      const dir = privateDir(path, action === "init");
      const file = join(dir, "observations.json");
      const status = locked(dir, () => {
        const now = Date.now();
        let journal = action === "init" ? [] : readPrivate(file) as Journal;
        const draft = "draft-" + (journal.length + 1) + ".json";
        const target = join(dir, draft);
        if (action === "sheet") {
          savePrivateText(join(dir,"pairs.csv"), comparisonSheet(journal,now));
          return report(journal,now);
        }
        if (action === "snapshot") {
          const stats = report(journal, now);
          // Explicit projection. No arm detail, timing or quota for incomplete pairs.
          const summary = pilotSnapshot.parse({ v: 1, at: now, pairs: stats.pairs, decision: stats.decision,
            release: stats.release.decision, releaseUntil: "releaseUntil" in stats.release ? stats.release.releaseUntil : undefined,
            operatingIncluded: "monthlySpendUsd" in stats.release && stats.release.monthlySpendUsd ? true : undefined,
            savings: stats.release.cashSavingsUsd,
            byProvider: "byProvider" in stats ? stats.byProvider : null });
          savePrivate(join(dir,"summary.json"), summary);
          return stats;
        }
        if (action === "draft") {
          const event = replay(journal, now).draft(now);
          if (!existsSync(target)) savePrivate(target, event);
          return { ...report(journal, now), draft };
        }
        if (action !== "init" && action !== "status") {
          const event = action === "record" ? readPrivate(input ?? target) :
            action === "resume" ? { type: action } : { type: action, reason: input };
          journal = record(journal, event, now, Object.keys(process.env));
        }
        const result = report(journal, now);
        if (action !== "status") savePrivate(file, journal);
        return result;
      });
      console.log(JSON.stringify(status, null, 2));
      if (status.decision === "hold" || status.release.decision === "revert") process.exitCode = 1;
    }
  } catch (error) { fail(error); }
}
