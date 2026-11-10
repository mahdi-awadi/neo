# WCCA W8.3: company goals, departments and review rhythm

**Status:** product proposal for operator review, 2026-11-10. No company-layer code, migration, schedule, model call or runtime configuration is authorized by this proposal.
**Review requirement:** `docs/superpowers/plans/2026-10-04-neo-research-improvements.md`, P8, says this changes the product model and needs its own design spec and operator review before code. The world-class plan W8.3 retains “its own spec first.”
**Related work:** W8.1/W8.2 are independently buildable under `2026-11-10-wcca-w8-parallel-work.md`; the existing attention board, todo queue, loops, decisions, verified outcomes, history and usage accounting remain the foundation.

## 1. Proposed product decision

Adopt **operator-owned goals with evidence-based reviews**. A department is a named view over existing projects, worker profiles and loops. The company proposes tomorrow's work; Neo approves the exact proposed todos. A weekly review reports progress and suggests changes, without granting new autonomy, changing policies or launching work.

This is the recommended product model, not a record of operator acceptance. One review can approve it as a whole or identify amendments before an implementation spec/plan is finalized. Numeric safeguards are implementation defaults; the decisions that matter are what a goal means, when it counts as achieved, what department budgets control, and whether the evening plan proposes or executes.

## 2. Operator experience

The existing board gains a Goals view, not a second inbox. Each goal shows its project/department, target, latest measured value and age, review date, linked todos, verified results, live-state facts when relevant, token usage and open decisions. A goal with no current observation says “not measured,” never “on track” by inference.

Opening a goal shows its definition, observation history and linked work on the existing todo/attention surfaces. Neo can create/edit/pause/archive a goal, link/unlink a todo, request a review or accept/reject an achievement proposal. Every change is attributable; editing a target creates a new version rather than making old evidence appear to satisfy a new definition.

An evening card proposes a bounded ordered list of tomorrow's todos with goal, project, brief, acceptance, size, work class and dependency notes. Neo can approve the exact list, reject it, or request a revised proposal. Editing yields a new hash/card; an old button cannot approve a changed list. Approval queues work; it does not approve any later push, merge, CI run or deployment.

A weekly review compares each goal with its previous accepted definition and observations, explains completed/failed/blocked/not-live work, reports tokens and interventions, and recommends next steps. Recommendations are plain proposals. No goals, budgets, policies, schedules or live services change simply because the review recommends it.

## 3. Goal semantics

Proposed goal fields: stable id, title, description, owner (the operator), project set, optional department, metric definition, target/comparator, review date, state, definition version and evidence policy. State is `draft | active | paused | achieved | archived`; overdue is derived from review date and current state, not a separate lifecycle.

Supported first-release metric kinds:

1. **Verified-work count:** number of distinct linked logical todos whose latest accepted outcome meets the declared verdict and evidence requirements. Retries count once; rejected acceptance and reopened work stop contributing. A version-bound verification is required where the work kind requires it.
2. **Live-work count:** linked verified changes also confirmed live by the existing live-facts reader; unknown ancestry/live version contributes no success. This is the choice for release/incident goals.
3. **Operator observation:** a dated numeric value with unit and cited source, entered or explicitly accepted by Neo. It may represent an external business outcome the engine cannot observe safely. Models may propose the observation; they cannot accept it.

Use explicit units and integer/finite numeric validation, with `>=`, `<=`, or `=` comparator. Reject an undefined denominator or an incompatible unit. No arbitrary SQL, shell command, customer telemetry, new analytics provider or model-estimated KPI becomes a trusted metric in the first release. Additional metric adapters require their own accepted evidence contract.

Meeting a target creates an achievement proposal with the goal-version hash and exact observation/evidence references. Neo accepts achievement; stale evidence or a changed definition invalidates the card. A regression after achievement opens one attention item and offers a new review; it never silently rewrites history or restarts work.

Proposed choice: require this final operator acceptance even for a deterministic count. It makes “goal achieved” a deliberate business judgment, separate from “todo verified.” Alternative: automatic achievement for trusted metrics; lower operator effort, but it can overstate a business outcome when the chosen metric becomes a poor proxy.

## 4. Departments

A department is configuration naming an allowed set of existing projects, an existing worker profile, optional existing loops and review cadence. It does not create another worker runtime, filesystem root, inbox, queue, project memory, approval policy or AI executive.

The obsolete `memory.scopes` proposal is not revived. Project auto-memory remains governed by ADR-0100; department context consists of approved goal definitions, bounded linked-work evidence and existing task-history queries. It cannot read customer-tainted history or widen cross-project access.

Membership does not confer deployment authority. A profile cannot override source/provider firewall, governor, per-project limits, interactive reserve, protected files, publication policy or verification. Missing project/profile/loop references make that department unavailable with a clear operator-facing reason; they never fall back to a more privileged profile.

## 5. Budget semantics

Replace the superseded dollar-per-day department field with **background token allowance per UTC day**, disabled until the operator supplies a value. No numeric spending allowance is invented for a real department. Existing provider window-share metrics appear beside it; do not pretend a token count is an authoritative subscription balance.

The allowance gates only new department-originated background work. Interactive turns preserve the originating trigger and are reported but not blocked by the department background allowance. Existing global interactive reserve, cooldown and provider rate limits remain stronger gates. Budget exhaustion pauses new department dispatches/reviews; it does not kill running work or interrupt a migration.

Book actual tokens of linked dispatches, retries, reviewers and scheduled planning/review runs through existing spend entries. Count a spend entry once, including when a todo has several goals. Store one immutable initiating department on the order/todo lineage; linking additional goals does not duplicate spend. Child dispatches and synthesis inherit that department; a plan cannot escape accounting by spawning more work.

Unknown usage cannot be reported as zero or unlimited remaining. Show unknown/incomplete evidence, and hold new department-originated background work until accounting is reliable. A day reset follows the documented UTC boundary; operator-facing times render in their configured timezone. Changing a department allowance does not erase today's spent amount.

Alternative considered: percent allocation of subscription windows. Rejected for first release: shared-window usage samples are aggregate external facts, not reliably divisible reservations among departments. Report window share without claiming per-department provider quota enforcement.

## 6. Planning and review rhythm

Reuse existing loops and the background budget path. New evening-plan and weekly-review loops are created disabled and observed first. Their deterministic gates require an active opted-in department, due cadence, new relevant evidence, available budget and no equivalent open proposal. They do not wake a model merely because the clock ticked.

The model may propose a plan/review using bounded trusted evidence. The engine validates project membership, goal versions, work kinds/acceptance, budget facts, counts, source, duplicate request key and publication rules. Invalid proposals produce a bounded explanation; no todo is created. One proposal per department/date/version coalesces repeated attempts.

An approved evening proposal atomically creates existing todos or one `dispatch_many` batch where dependencies make it appropriate. A proposal may be accepted even if batch dispatch is disabled by using ordinary queue submissions transactionally; it cannot implicitly enable W8.1/W8.2. The card names scheduling semantics: “queue now for the next allowed background release” versus a future one-shot trigger. Default recommendation is explicit next-day scheduling at the department's configured local time, with the timezone visible on the card; no actual time is selected until the operator configures a department.

Missed scheduled times follow the existing one-shot trigger contract: one catch-up after restart, not a burst of every missed interval. DST ambiguity uses the established trigger policy and is displayed before approval. Pausing a goal/department cancels only its unapproved future proposals; queued/running work remains visible and requires explicit existing todo cancellation/stop actions.

Weekly reviews are reports, not scheduled approval bypasses. A review can suggest increasing budget, revising a metric, archiving a goal, making a verified change live or dropping a gate; each action still follows its own existing operator decision path.

## 7. Data and interface direction

Reuse `project_todos` for every work item and existing attention/decisions for proposals. New goal records and versioned observations are domain facts, not a second work table. Link todos to goals with a relation so one todo can support several goals without duplicated execution or spend. Keep review/report pointers in existing history with provenance rather than a second searchable archive.

No migration number is reserved here; choose the next free version after W8.1/W8.2 implementation. Proposed module seam: `goalProgress(goalVersion, linkedWorkFacts, observations): GoalProgress`, a pure deterministic calculation shared by board and cards. A small company-planning module validates model proposals and admits approved work through the existing queue/batch interface. Runtime wiring uses existing loops; no second scheduler.

Before implementation, the detailed spec must fix exact schema, public fields, normalization limits, command/card routes, locale keys, cadence semantics and immutable approval hashes. Those technical choices can follow this product decision; they do not justify inventing another product model during coding.

## 8. Acceptance scenarios for the later implementation plan

- A goal “three fixes live” has three verified branches and only two live commits: show 2/3, no achievement proposal.
- A linked todo retries three times: one contribution, all attempts' tokens accounted once in its department.
- A todo supports two goals: both can cite its evidence; department spend is counted once.
- A metric has no current observation: show unknown with age/source; no fabricated trend.
- Neo edits a target while an achievement card is open: stale acceptance is refused and the new version is reviewed.
- A department's background allowance is exhausted: scheduled planning holds; Neo's interactive question still runs under existing global rules.
- An evening proposal contains an unknown project or a forbidden customer route: no partial todo admission.
- Two clicks/restarts replay one approved plan: exactly one set of todos, one receipt and stable ids.
- A company plan requests a push or deployment: queued work still needs fresh approval for that specific external action; plan approval cannot supply it.
- A goal is paused while its worker runs: work is neither lost nor killed; the board clearly shows both states.
- Batch/parallel settings are off: accepted ordinary work remains serial; no capability is silently enabled.
- Arabic and English board/cards show the same definition, progress, times, status and evidence, with RTL-safe identifiers.
- No metric, review or department exposes customer text, secret config, private runtime credentials or unfenced project memory.

## 9. Review request to present after independent work

Recommend approval of this whole product model: operator-owned goals; explicit trusted metric kinds; operator acceptance of achievement; departments as existing-project/profile views; background-only token allowances; evening plans requiring exact approval; weekly reviews as proposals. Review specifically whether achievement should require the proposed final acceptance, and whether the proposed background-only accounting matches how Neo wants departments governed.

Real project goals, numeric targets, department membership, allowances and schedules are later configuration choices. They are not prerequisites to reviewing/building a dormant implementation, and no real values should be invented now. Once this model is accepted, write the detailed implementation plan and build locally with every new schedule/feature disabled. Actual activation remains a separate operator action.
