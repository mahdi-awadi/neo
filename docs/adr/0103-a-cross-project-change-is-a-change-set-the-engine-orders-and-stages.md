# A cross-project change is a change-set the engine orders and stages

**Status:** accepted (2026-11-08; operator order: "W6: design with recommendations (record ADR/spec), then build").
Built on dev (2026-11-08), not live. A build on `dev` is live only after the operator's reload (ADR-0054).
World-class plan W6 "Cross-project" (`docs/superpowers/plans/2026-11-02-world-class-coding-agent.md`, tasks 6.1–6.5,
review focus 8), as the roadmap of 2026-11-06 placed it (`docs/superpowers/plans/2026-11-06-neo-status-and-roadmap.md`
§3.1 "Keep, later; join 6.1 to 5.1 — one registry for projects and their environments, not two", and step 23). The
operator accepted every recommendation of that roadmap on 2026-11-06.
Spec and build plan: `docs/superpowers/specs/2026-11-08-wcca-w6-cross-project.md` (its §23 is the task list; there is
no separate plan file).
Related: ADR-0008 (todo queue), ADR-0010 (contained errors), ADR-0018 (attention items, polling), ADR-0043/0050/0061
(project notes, questions, project messages: the one channel between projects), ADR-0049 (decision cards), ADR-0054
(done means live), ADR-0065 (needs-you classes), ADR-0067 (history firewall), ADR-0072 (order sizes), ADR-0080/0081
(fresh approval for publication and CI), ADR-0084 (bounded commands), ADR-0085 (W1 verification), ADR-0086 (W2
`what_changed`), ADR-0093 (customer fence), ADR-0095/0096 (W5 registry and deploys), ADR-0097 (W3: Neo only reads
GitHub; engine decisions; run heads).

Numbering: the world-class plan named this ADR 0092. ADR-0092 to ADR-0102 are used, so W6 takes 0103.

## Context

The world-class plan's W6 asks for three things that project notes do not give: a registry that knows which project
provides and which consumes each API, an order for a change that crosses projects, and contract gates against the
version that actually runs. Checked read-only on 2026-11-08 at `dev` `13214cb`:

- **The one registry exists and reserves room for this.** W5 built `src/engine/project-registry.ts` from the engine's
  config only (hosts, environments, endpoints), frozen, with no setter. Its header says "W6.1 joins it as `catalog?`,
  never set by W5" (`project-registry.ts:1`). The W5 spec's §4.3 is the contract: the descriptive catalogue
  (`neo.yaml`: type, owner, `dependsOn`, `providesApis`, `consumesApis`) joins the same module, and nothing in a
  project folder may set where production is or who deploys it. Two tests pin it (`tests/project-registry.test.ts:200`
  and `:213`; the second forbids any registry member whose name starts with `set`, `add`, `put` or `catalog`).
- **The live version is a W5 fact, not a new table.** The plan wanted a `deployed(project, env, version, at)` table.
  W5 records the same facts already: the live belief (`deploy-live:<project>:<env>`, `deploy-runner.ts:105`), the
  version probe per environment (`deploy:<project>:<env>`), and `deploy_seen` events with `env`
  (`ledger.ts:3779-3792`). Two readers interpret them today, with slightly different code: the incident tick
  (`incident-tick.ts:172`, `deployMetaFor`) and `what_changed` (`what-changed.ts:231`). `fixContained`
  (`incident-tick.ts:49`) already answers "does the running version hold this commit".
- **W1 already has a contract group, but it runs blind.** `.neo/checks.json` may declare `groups.contract`
  (`verify-policy.ts:179-184`), and a `contract` work kind requires that evidence (`verify-profile.ts:52`). The producer
  runs each command once, as written (`verify-producers.ts:63-81`). Nothing tells a check which environment it is for,
  or which contract runs there.
- **Neo publishes nothing by itself.** Every push, merge (local merges included) and pull needs fresh operator
  approval (ADR-0081; `github-actions-policy.ts:99` fences `git merge` and `git pull`). Neo opens no PR and writes
  nothing to GitHub (ADR-0097). So "consumer PRs stay drafts until their hold lifts" (plan 6.2) has nothing to stand on.
- **The seams W6 needs exist.** Engine decisions with typed handlers (`engine-decisions.ts`; the W3 spec §8 reserves
  the kinds `changeset` and `changeset-leg`). Run heads on every order and PR links by commit (ADR-0097), which give a
  squash-merged leg its merge commit. The todo queue (ADR-0008) with idempotent engine-made todos (W3's unique round
  index). The verification hub with a commit-only revision check (`verify-hub.ts:300`). Project notes for questions
  (ADR-0050).
- **Projects share repositories.** A project folder can sit inside another project's repository (one working tree).
  Two legs there are one change, whatever their file lists say.
- **The newest ledger version is v24** (`ledger-migrations.ts:871`). W6 takes v25.

## Decision

Everything below is off by default (`catalog.enabled`, `changesets.enabled`, the `compat-matrix` loop). A project
without `neo.yaml` behaves exactly as today.

1. **One registry, with a project graph from accepted catalogue entries.**
   - A project describes itself in `neo.yaml` at its repository root, in the Backstage descriptor format: one
     `kind: Component` (its type, lifecycle, owner, `providesApis`, `consumesApis`, `dependsOn`) and one `kind: API`
     document per API it provides, whose `spec.definition.$text` names the **contract file** in the repository.
   - The engine reads it from the committed tip of the project's base branch, never from the working tree, inside the
     repo scan. The input is hostile: a size cap, a YAML node and depth budget (alias expansion counted), a schema, and
     repository-relative paths only. No field of it can name an environment, a host, a deploy owner or a migration
     rule: those fields are ignored, with a warning (the W5 contract).
   - **A version counts only after the operator accepts it**, the first one included, by a hash-bound tap or command,
     exactly like a verification policy (ADR-0085). Until then the last accepted version stays. A worker who removes a
     consumer edge cannot weaken a breaking change-set's gate without the operator seeing the diff.
   - The registry gains one member, `graph()`. It returns the **project graph**: who provides and who consumes each API,
     who depends on whom, the **blast radius** of a project (everything that depends on it, directly or through
     others), and its forward dependencies. It is built from the accepted entries the ledger holds, so an acceptance
     takes effect at once with no restart, and the registry keeps no setter. Dangling references, cycles and two
     projects claiming one API or one name become attention items. `what_changed` adds what a project's dependencies
     changed in the same window (the W2 hook).

2. **A cross-project change is a change-set: the chief of staff plans it, code checks and orders it, the operator
   approves it once.**
   - The company tool `change_set` proposes one: a title, a kind (`additive` or `breaking`), the APIs, the target
     environments, and one self-contained brief per **leg**. A leg is one project's part, with a role: `provider`
     (additive), `expand`, `consumer` or `contract`.
   - Code derives the order from the roles; the caller cannot pass one. Additive: provider, then consumers. Breaking:
     expand (serve old and new together), then consumers, then contract (remove the old). A breaking change-set without
     an expand leg, or in any provider-first order, is refused (review focus 8).
   - A breaking change-set must have a leg for every consumer of the API in the graph. An additive one needs only the
     consumers that adopt the change.
   - Creation is refused unless every leg's project has an accepted verification policy with the contract checks its
     role needs, and unless no other open change-set on the same API is breaking.
   - One approval card (engine decision `changeset`, bound to the plan's hash) carries the whole plan. Nothing starts
     before the tap. A tap re-checks the plan; a plan that no longer holds is superseded, never started.

3. **One gate per leg: a leg starts only when every leg before it is live in every target environment.**
   - "Live" is a **live fact** the engine reads, never a claim: W5's live belief or version probe holds the leg's commit
     (or the merge commit of the PR W3 linked to the leg's order); for a library, a release tag on the remote holds it;
     for a project with no environments, the remote base branch holds it; for an app, whose installed versions Neo
     cannot see, the operator's recorded confirmation. One shared reader serves the live version to the incident tick,
     `what_changed` and W6.
   - Because nothing starts before what it needs is live, **every leg is safe to publish the moment it is verified**.
     So a leg is an ordinary todo in its project's queue (ADR-0008), working the way that project always works. There
     is no hold branch, no draft PR and no merge by Neo.
   - A leg's run always has verification with enforce semantics, whatever the project's mode, and always needs
     `contract` evidence. Provider legs also pass a **leg gate**: the compatibility cells of the consumers that run.
   - A leg that was live and is no longer (a rollback) holds back the legs after it and raises one decision.

4. **Neo never publishes a leg.** The operator makes each verified leg live the usual way: a push or merge with fresh
   approval (ADR-0081). For a target Neo deploys (`owner: neo`), the engine proposes the W5 deploy of the leg, in the
   order of the target environments, and only the operator's tap on the deploy card starts it. There is no
   cross-repository transaction and no automatic revert: the staged order keeps every intermediate state compatible,
   so a failure or a cancel leaves every environment working.

5. **Contract gates run exit-code tools against the version that is live.**
   - A contract check in `.neo/checks.json` gains a side and engine-filled placeholders. Provider side (`{base}`,
     `{head}`): does the new contract keep the baseline working? Consumer side (`{contract}`): does this code work with
     that contract? Plus `{env}`, `{api}` and `{sha}`. The engine materialises contract files from git, fills the
     placeholders with values it generates, and runs argv arrays through the bounded runner.
   - Only the exit code decides: 0 passes, anything else fails, and a spawn error or exit 125, 126 or 127 means the
     tool is missing: **unavailable, never green**. A policy without the new fields hashes as before.
   - The **contract baseline** is the contract at the order's base for an ordinary order, and the contract live in the
     environment for a leg or a deploy. Once a contract leg's gate opened in an environment, its own contract becomes
     the baseline there, so its sanctioned removal is not refused again at deploy time.
   - A **compatibility cell** is one consumer, at one commit, checked against one contract in one environment. Cells
     are cached in the ledger by their inputs, and together they form the **compatibility matrix**.
   - The contract leg needs, for every consumer of the API and every target environment, a passing cell at the
     consumer's live commit, or the operator's confirmation. Otherwise one decision offers to confirm, to wait, or to
     skip the contract leg: that keeps both contracts and is always safe.
   - The same cells protect W5: a proposal for a project with graph edges is refused when a cell fails; a cell that
     cannot run is shown on the card as "not checked", never as a pass; break-glass may skip the step.

6. **The engine writes the handoff file.** Before a leg after the first starts, the engine generates its handoff
   from facts: the contract diff from git, the live commits per environment, the earlier legs' claims as quoted data
   (secrets redacted), and what the leg must prove. It writes the file to `.neo/handoffs/` in the leg's project, which
   the engine excludes from git locally (`info/exclude`). The brief names it, the ledger keeps its text, and the file
   goes when the change-set ends. Questions go through `project_notes ask`: W6 adds no channel.

7. **One failure, one decision, only the dependents wait.** A failed leg moves only the legs that depend on it to
   `paused`, and raises one engine decision `changeset-leg`. Its options: retry (the same todo), cancel, or skip, where
   skipping is safe (an additive consumer, or the contract leg). Legs that do not depend on it go on. Two legs that
   nothing orders but that change one repository or one real file are an **impossible split**: refused at creation,
   and paused with one decision when it shows only at run time.

8. **Surfaces and the firewall.** The `change_set` tool exists only on the company's operator path: never on a customer
   chat, ingress, consult, loop or replay, never for a customer-driven session (checked per call) or a thread with
   customer lineage. Commands `/changeset`, `/catalog`, `/blast` and `/compat`; a console Change-sets panel, a project
   Catalogue block and the matrix; new attention kinds with AR and EN text; every number, commit, version, environment
   and date an LTR isolate. Ledger v25 holds catalogue versions, change-sets, legs, cells and the todo's leg link (with
   a unique index on open leg todos, so a crash never queues a leg twice).

## The plan's wording, re-mapped to the code (spec §0.1)

- **6.1** A new `project-registry.ts` with `registry()` and `blastRadius()`: the file exists (W5). It gains `graph()`,
  and `blastRadius` lives on the graph. `neo.yaml`'s `environments` and `migrations.compat` are not read: W5 owns
  environments, and it computes migration compatibility per deploy range from verified claims.
- **6.2** "consumers held until the provider is deployed; consumer PRs draft until their hold lifts": with the one gate,
  a consumer's work starts only after the provider is live, so no draft waits. The tables are `changesets` and
  `changeset_legs` in v25 (not v23), with no branch or PR column: when the operator opens a PR, W3 links it.
- **6.3** `docs/handoffs/<id>.md`: a file under `docs/` is tracked work for the dirty check, the commit finish and
  `git add -A`. The handoff lives in `.neo/handoffs/` and is excluded locally; every leg after the first gets one
  (the contract leg too).
- **6.4** "migration 23: `deployed(...)` written by W5.5": W5's live facts serve it; no second table. The checks get a
  side and placeholders, so `oasdiff` and `pact-broker can-i-deploy --to-environment {env}` are just declared commands.
- **6.5** "two legs listing the same file in `touches`": the rule grows to one repository (one working tree) and one
  real file, and it is checked again at run time from the legs' real changes.

## Rejected options

- **A second messaging channel for cross-project work.** Project notes are the one channel (ADR-0043/0050/0061): a
  leg asks with `project_notes ask`. A handoff file is a generated document, not a message, and the change-set thread
  carries the status lines.
- **A cross-repository transaction** (all legs merge and deploy at once, two-phase commit across repositories, or a
  saga that reverts the earlier legs on a failure). Git has no atomic commit across repositories, and deploys of
  different projects are separate events. An automatic revert is itself a publication that needs approval, and it can
  be wrong. The staged order makes every intermediate state valid, so atomicity is not needed.
- **Provider-first order for breaking changes.** The provider would remove what consumers still use, and every
  consumer breaks until it catches up. Refused in code (review focus 8).
- **A second registry** (a catalogue service, a Backstage instance, or a projects table beside W5's registry). Two
  lists of projects drift. The W5 contract and the roadmap say one registry; the graph is a member of it.
  `catalog_versions` stores descriptors and their acceptance, as `verify_policies` stores policies; it lists no project
  by itself.
- **The catalogue in Neo's `config.json`.** It describes the code (its APIs and contract files) and must change in the
  same commit as the code. The config is machine-local and untracked.
- **Taking the committed `neo.yaml` without acceptance.** A worker commit could drop a consumer edge, and a breaking
  change-set would then skip that consumer. The accept tap mirrors W1's policy rule.
- **A Neo-only descriptor format.** Backstage fields are known, documented and can be imported later. Neo reads a
  strict subset of them.
- **Edges guessed from code** (imports, generated clients, compose links). A wrong edge is a wrong gate. A worker may
  write `neo.yaml` from the code, and the operator accepts it.
- **Early start** (consumers work while the provider is not live yet, and are verified again later). It means two
  verifications, branches that go stale, and a gate against a contract that does not run anywhere yet. The plan's own
  gate is "against the version actually deployed".
- **Leg branches, worktrees and draft PRs held until the hold lifts.** Neo opens no PR (ADR-0097), and with the one
  gate a leg's commits are safe when they are made. A worktree per leg would also split a project's work from its
  queue (ADR-0008).
- **An engine merge or push after a card tap.** ADR-0097 keeps Neo from writing to GitHub. A push starts the project's
  own pipelines, whose effects the engine cannot list on a card. A W5 deploy is different: the engine owns it from end
  to end, and that is the only publication the change-set proposes.
- **A required Pact Broker.** It is a new service with its own secrets. A project that has one declares
  `can-i-deploy` as a consumer-side check, and the engine's own matrix needs no broker.
- **An AI that judges compatibility.** The chief of staff proposes the kind and the legs; exit codes, git facts and
  the graph decide.
- **Every consumer's full test suite as the matrix.** It is too slow for each cell. Only the declared contract checks
  run, after the project's setup.

## Consequences

- **At the reload, with everything off**, the ledger migrates to v25 and nothing visible changes. A policy without
  contract sides hashes as before, every W1–W5 and W7 test passes unedited, and the W5 registry tests too: the new
  member is `graph`.
- **The operator's work:** accept each project's catalogue version, accept contract checks per project (W1), approve
  each change-set once, and make each verified leg live (or tap its W5 deploy card). Neo pushes, merges and deploys
  nothing without that.
- **Durable data.** Ledger v25 (spec §11) adds `catalog_versions`, `changesets`, `changeset_legs`, `compat_cells`,
  `project_todos.changeset_leg_id` and a partial unique index on the open leg todos. It is frozen once shipped.
- **New kinds.** Attention sources `catalog` and `changeset`; engine decision kinds `changeset` and `changeset-leg`; a
  verification trigger `compat`; the W5 deploy manifest gains a `compatibility` field only when cells ran, so older
  manifest hashes are unchanged.
- **W5 changes a little:** one proposal step (compatibility), one card line, one break-glass skip, and an engine caller
  for the proposals that change-sets make. The incident tick and `what_changed` read the live version through the
  shared reader, with the same results.
- **Known limits.** A contract gate is only as good as the declared tool and the committed contract file. Neo cannot
  see which app versions users run, so apps need the operator's confirmation. A squash merge with no linked PR is not
  seen as live until the operator confirms it. The fences stay tool-level (ADR-0084 D3). A project whose live version
  is unknown holds its dependents until someone confirms it.
- **Built is not live** (ADR-0054): the last task of the spec records the build commit in this status line.

## Checking live commits · 21 December 2026

The Git reader asks `git merge-base --is-ancestor` once for both
revisions. Git resolves the two objects and reports containment with
exit 0, or its absence with exit 1. A failure to resolve either commit,
a timeout or an interrupted read leaves containment unknown. Previously
two preliminary object checks ran before a boolean query that could
classify an error in the last step as a definite negative.

For version probes, Neo still verifies that the observed revision
resolves to a commit in the current repository. Once that succeeds,
equal full commit IDs prove containment without a separate ancestry
query. A missing commit still gets the existing single fetch attempt.
Short forms, different revisions and squash merges go through the
ancestry check. No proof is carried over to a later observation.
