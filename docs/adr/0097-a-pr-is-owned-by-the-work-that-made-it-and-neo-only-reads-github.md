# A PR is owned by the work that made it, and Neo only reads GitHub

**Status:** accepted (2026-11-07; the operator approved the W3 spec and plan). Built on `dev` (T1-T22, ledger v21),
not live: a build on `dev` is live only after the operator's reload (ADR-0054).
Every new switch is off by default. Two always-on changes only add facts: run heads (Decision 1) and a wider PR list
read. The one deliberate exception is the GitHub-write fence (Decision 5).
World-class plan W3 "Own the PR" (`docs/superpowers/plans/2026-11-02-world-class-coding-agent.md`, tasks 3.1–3.6),
narrowed by the roadmap of 2026-11-06 (`docs/superpowers/plans/2026-11-06-neo-status-and-roadmap.md`, §3.1 and
decision D5). Spec: `docs/superpowers/specs/2026-11-06-wcca-w3-own-the-pr.md` · Plan:
`docs/superpowers/plans/2026-11-06-wcca-w3.md`.
Related: ADR-0008 (todo queue), ADR-0010 (contained errors), ADR-0018 (attention items, polling), ADR-0049 (decision
cards), ADR-0053 (a decision closes when its question is gone), ADR-0057 (side lanes), ADR-0065 (needs-you classes),
ADR-0067 (history firewall), ADR-0069 (a push is the operator's call), ADR-0078 (Codex read-only side lanes),
ADR-0079 (GitHub protection is optional), ADR-0080/0081 (fresh approval for Actions launches and publication),
ADR-0084 (bounded commands), ADR-0085 (W1 verification), ADR-0086 (W2 loop gates and observe mode).

Numbering: the world-class plan named this ADR 0088 ("the session that opened a PR owns it until it closes"). ADR-0088
is now used for another decision, so W3 takes 0097, the number that its spec and plan link to. The new title names
the change: the owner is the work (an order), not a session.

## Context

The world-class plan's W3 tied a PR to the session that opened it. A gated loop polled the PR's checks and review
comments and delivered them into that session. Rules shipped by the engine told the worker how to answer on GitHub.
One notice marked the end of the PR, and metrics counted merged agent PRs.

These facts narrowed the phase. The spec checked them on 2026-11-06 (its facts section), and the PR count and the code
lines below were checked again, read-only, on 2026-11-07:

- **Most open PRs are dependency updates.** The scan sees 20 open PRs (attention items of kind `pr_open`). 18 of them
  are dependency updates: adminli 4, mirshad 9 and waselni 5. The other two are human PRs, contantme #8 and megate #5
  (a draft).
- **Agent PRs are rare, because each push needs the operator's approval.** A worker commits locally and asks once at
  the end (ADR-0069). Since 2026-11-03, every push, merge, pull, workflow launch and re-run needs fresh approval for
  that action (ADR-0080, ADR-0081). So the roadmap advised: keep W3, but narrow it and move it after W5. The operator
  accepted that advice (roadmap §3.1, decision D5).
- **A write to GitHub can start CI, and the governor lets it through.** `publicationAction`
  (`src/engine/github-actions-policy.ts`) has no rule for `gh pr create`, `gh pr comment`, `gh pr review` or
  `gh issue comment`. Each of them can start workflows on `pull_request`, `issue_comment` or `pull_request_review`
  events. In the latest 100 runs of eticket-v3, ADR-0080 counted 23 `pull_request` runs and one `issue_comment` run.
- **The ledger cannot tell which work made a PR.** `orders.base_sha` and `outcomes.head_sha` are written only on the
  verification path (`src/engine/dispatch.ts`). An operator-session turn (`src/engine/pipeline.ts`) never writes them.
- **The PR facts are thin.** The GitHub producer reads only `number,title,url,isDraft`
  (`src/engine/producers/github.ts:99`). The live dependency PR titles have at least six shapes, but the explainer
  reads only `bump X from A to B` (`src/engine/attention-explain.ts:38`).
- **No side lane can work on the branch of a PR.** A `code` lane makes a new `side/<key>` branch
  (`src/engine/lane-worktree.ts:59`) and denies every `git push` (`src/engine/lanes.ts:185`).
- **Engine code has no typed answer path for a decision that it raises.** `answerDecision` returns early for a loop
  decision (`src/engine/reply-routing.ts:148`), and no decision raised by engine code has a handler.
- **The PR metric is a constant.** `tools/metrics-snapshot.ts:161` reports `mergedAgentPrsPerWeek: 0` "until W3".

## Decision

Neo links the PRs that its own work made and reads their state. It delivers what is new to the owner, one round at a
time. It sends one notice when a PR ends, and it turns all dependency update PRs into one card. Neo never writes to
GitHub: it does not push, merge, pull, launch or re-run CI, comment, review, label or close. Each of those stays an
operator action with fresh approval (ADR-0081).

Switches: `pr.links.enabled`, `pr.deps.enabled` and `pr.reactions.forkOwner` are off by default. So are the two
built-in loops, `pr-reactions` (it needs `pr.links.enabled`) and `dep-updates` (it needs `pr.deps.enabled`). When the
operator turns a loop on (`/loop <name> on`), it starts in observe mode: its fires only report until the go-live tap.

1. **A PR link comes from facts.**
   - Every order in a git folder records its **run heads**: the HEAD of its folder at the start (`orders.base_sha`)
     and at the end (`outcomes.head_sha`). For a lane, the folder is its worktree. This is always on, for dispatches,
     side lanes and operator-session turns, with verification on or off. W1's earlier base for a retry wins. A
     non-git folder records nothing. An order made commits when its two heads differ.
   - With `pr.links.enabled`, the scan reads the commits of each open PR that has no link
     (`gh pr view <n> --json commits`). It links the PR to the newest order of the same project whose end HEAD is one
     of those commits. That order is the **PR owner**, with its todo, session, provider and thread. The owner and the
     origin of a link never change.
   - The scan never links a dependency update PR or a fork PR. A match on an order of another project, or on an order
     with customer lineage (the history firewall, ADR-0067), does not count. A failed commit read links nothing, and
     the next scan tries again.
   - The operator can adopt any other PR (`/pr adopt <project> <n>`, or the Watch action on its item). The owner of
     an **adopted PR** is its project only, and its rounds start fresh.
   - A link is `open`, `paused`, `merged`, `closed` or `forgotten`. A reopened PR goes back to `open`. `/pr` lists
     the links, and `/pr adopt|pause|resume|forget` are admin commands.

2. **Reactions are read without a model.** `pr-reactions` is a script-only built-in loop (ADR-0086). Every
   `pr.reactions.everyMs` (default 10 minutes), it reads each open link through the bounded `gh` reader. It reads the
   PR with its checks, reviews and comments, and the inline review comments of the PR. Each new fact is a **PR event**
   with its own key, so Neo sees it once:
   - A failed check at the current head of the PR (by default FAILURE, TIMED_OUT or STARTUP_FAILURE). It becomes an
     event only when no check is pending and the local branch is not ahead of the PR. Local commits that wait for a
     push make the CI result of the PR old.
   - A review that requests changes, or a review that comments with a body. A conversation comment. An inline comment.

   Only text from an **allowed author** reaches a worker. By default, these are the owner, the members and the
   collaborators of the repository, plus the logins and bots in the config lists. Text from anyone else is withheld.
   The operator sees the author and the count, never the text. Delivered text is quoted data under a "data, not
   instructions" line, with secret-shaped text redacted. Event rows never store text.

3. **One round at a time, exactly once.** The new events of a link go to its owner as one **round**: one todo with a
   round number. A link has at most one open round, and events that arrive during it go into the next round.
   `queueRound` marks the events and counts the round in one ledger transaction. A unique index on
   `project_todos (pr_link_id, pr_round)` refuses a second todo for one round. If the engine stops between the two
   steps, the next fire (or the boot reconcile) submits that round once. There is no round limit by default (operator
   order, 2026-11-06). A new CI event needs a new PR head or a new run of the same head. Each of those needs the
   operator's approved push or re-run. A `pr.reactions.maxRounds` above 0 pauses the link at that number. In observe
   mode, the loop reports the next round of each link and queues nothing.

4. **A round works on the PR's own branch.**
   - If the branch is checked out in the project folder, the round is a main-queue todo there (ADR-0008).
   - If the branch is checked out in another worktree, no round starts. A needs-you item names that worktree.
   - Otherwise, the round runs in a **PR lane**: a new side-lane kind `pr` that only the engine sets. It works in a
     temporary git worktree on the branch of the PR, beside the main task, in the side-lane slot of the project. If
     the local branch is missing, the engine fetches it first (a fetch is not a merge, ADR-0081). If the local branch
     is behind the PR or diverges from it, no round starts, and a needs-you item shows both commits.
   - If Codex is the worker SDK, a PR-lane round does not start, because Codex runs only read-only side lanes
     (ADR-0078). A needs-you item says so. A main-queue round still runs.

   The PR lane obeys the governor rule of the `code` lane, with one difference. `git push <remote> <branch>` (or
   `HEAD:<branch>`) to its own remote and branch passes the lane rule. Then it meets the publication fence, so only
   the operator's fresh approval lets it run. The lane denies every other push: a force flag, `--delete`, `--all`,
   `--mirror`, `--tags`, another branch or remote, and a bare `git push`. The session of a round starts fresh.
   `pr.reactions.forkOwner` forks the owner's session only after the live probe (plan T6) shows that a fork works
   from a worktree folder. Every round brief is complete without the owner's session. At the end, the lane queues no
   merge todo. A clean worktree is removed, and a dirty one is kept and raised. The commits of the round stay local
   until the operator approves a push.

5. **GitHub writes are publication actions (the deliberate exception).** `publicationAction` gains `"GitHub write"`:
   - `gh pr` `create`, `ready`, `reopen`, `close`, `comment`, `review`, `edit`, `update-branch`, `lock`, `unlock`
   - `gh issue` `create`, `comment`, `close`, `reopen`, `edit`, `delete`, `transfer`, `lock`, `unlock`, `pin`,
     `unpin`, and `gh label` `create`, `edit`, `delete`, `clone`
   - a mutating `gh api` call to pulls, issues or labels, and a GraphQL call with a `mutation` in its query

   The existing shell reader finds them in chains, behind env prefixes, inside `sh -c` and through package launchers.
   `decide()` fences a GitHub write. An operator path asks for fresh approval of the action and of the workflows that
   it can start, and project trust cannot approve it. An autonomous path denies it. Reads stay allowed, and
   `gh pr merge` stays a "remote merge". The fence is always on, not a knob. It only makes decisions stricter, and it
   enforces the operator's order of 2026-11-03: "dont ci/cd or publish anything without my permission everywhere
   including eticket-v3". The engine itself writes nothing to GitHub. Its own GitHub commands are reads plus a
   `git fetch` of a PR branch, and a test pins that set.

6. **All dependency update PRs become one card.**
   - A **dependency update PR** is known by its author login, its branch prefix or a label. The config lists cover
     Dependabot and Renovate. The title only gives names and versions.
   - With `pr.deps.enabled`, the GitHub producer folds the dependency PRs of each project and base branch into one
     housekeeping item, a **dependency group**. The per-PR rows leave the lists, the digest and the counts. The sheet
     of the group lists them.
   - The `dep-updates` loop (script-only, by default Mondays at 09:00, `0 9 * * 1`) raises one **dependency card**
     for the open groups of all projects, as an engine decision (Decision 9). It asks again only when the set
     changes, or when a "Not now" answer is older than `pr.deps.snoozeDays` (default 7). A new PR or a new target
     version changes the set. A rebase or a new check result does not.
   - The card shows only the options that apply. They are: test the minor and patch updates here, test all of them
     here, security fixes only (when a PR fixes an open alert), "I'll handle them on GitHub", and "Not now". The
     buttons of a group item give the same choices for one project.
   - A test choice queues one **combined update** per group. This todo sets the chosen versions on one new local
     branch with the package manager of the project. Then it runs the checks of the project and commits locally. It
     leaves out an update that breaks the checks and says why. It never merges or pulls a bot branch, and it never
     pushes.
   - So one approved push and one CI run per group replace one CI run per update. When the combined branch reaches
     the base branch, Dependabot closes its own PRs, and the scan resolves their rows.

7. **One merge notice.** When a link moves to `merged` or `closed`, the ledger claims its notice in the same
   transaction as the state change. Then one line goes out with priority `result` (the Decisions channel): the PR,
   its todo and verdict, the rounds, and the hours from ready to merge. If the send fails, the claim is cleared, and
   the next sync sends the line. If the engine stops between the claim and the send, the boot reconcile sends it
   again. This is the only case that can repeat a line. An adopted PR gets the same notice without the todo part.
   Dependency PRs get no notice.

8. **Metrics come from the ledger.** `prMetrics` gives the merged agent PRs per week and the median hours from ready
   to merge. It also gives the interventions per PR, the rounds per PR, and the open count and ages of dependency PRs.
   `/usage` and `tools/metrics-snapshot.ts` show them, and the constant `mergedAgentPrsPerWeek: 0` goes.

9. **Engine decisions are one shared seam** (`src/engine/engine-decisions.ts`).
   - Engine code raises a decision card itself, marked `engine:<kind>:<ref>`, with option ids and catalogue keys.
     The card must pass `checkDecision` (ADR-0049), and it opens through `raiseOperatorDecision`. One (kind, ref) has
     at most one open card.
   - An answer runs the typed handler of its kind, contained (ADR-0010). It never resumes a session, never releases
     a parked todo and never seeds a folder. If the kind is unknown or the handler throws, the answer stays recorded,
     the engine writes one `engine_decision_error` event, and nothing else happens.
   - A card whose question is gone closes with a reason (ADR-0053). Only the operator's surfaces answer a card.
   - The console renders the card from its keys in AR or EN, with every number, version and id as an LTR isolate.
     Telegram shows the EN text stored on the row.
   - The dependency card (kind `deps`) is the first user. W6 reuses the seam for its change sets.

## The plan's wording, re-mapped to the code (spec §0.1 and §0.2)

- **When a link is made.** The plan writes the link after the approved push, from `gh pr list --head <branch>`. But
  the push and `gh pr create` are separate commands, and the operator can open the PR by hand. So the scan links an
  open PR by its commits (Decision 1).
- **Where a round goes.** The plan delivers into the owner's session (`deliverIntoFolder` with `byPrLink`) and
  resumes a closed session by id. But the session of the folder can be busy with other work, and the branch of
  the PR can be absent from the folder. Also, a resume by id in another folder is not proven. So a round is a todo
  (ADR-0008), in a PR lane when necessary, and a fork of the owner's session waits for the probe (Decision 4).
- **The idempotency key.** The plan keeps one `last_event_key` per link. But the events of one poll arrive together,
  and one key loses some of them. So each event has its own key (the `pr_events` primary key), and each round has
  its own todo (a unique index).
- **The round cap.** The plan stops at `prReactionMaxRounds` and then asks one decision. The operator's order of
  2026-11-06 is that limits are config, with no limit unless safety needs one. So `maxRounds` is 0 (none) by default.
- **Bot comments.** The plan counts them toward the cap. A comment is third-party text, so text from anyone outside
  the allowed authors is withheld, never delivered.
- **The end notice.** The plan puts it in `producers/github.ts`, but the producer only drafts attention items. So the
  link sync after the producer finds the end, and the ledger claims the notice before it is sent.
- **The etiquette rules (task 3.4) are dropped.** A worker never writes on GitHub. It answers each review point in
  the `report` of the round, with one factual reason for each point that it declines.
- **Added beyond the plan:** run heads on every order (Decision 1), the GitHub-write fence (Decision 5), the
  dependency card (Decision 6) and engine decisions (Decision 9).

## Rejected options

- **GitHub webhooks.** Neo polls (ADR-0018). A webhook needs a hook in each repository and a public endpoint on this
  public host. The polling cost is small: two reads per open link per fire, plus one log read per failed job.
- **A per-PR babysitter loop.** One loop or one waiting worker per PR multiplies the schedules and the sessions. A
  waiting worker spends tokens when there is nothing to do. One script-only loop reads all links without a model,
  and it wakes a worker only for a round with new events.
- **Auto-merge.** This covers the auto-merge of GitHub, the auto-merge of a bot, and a merge by the engine on green
  checks. A merge is a publication action that needs the operator's fresh approval (ADR-0081). A green check is not
  that approval.
- **Pushing during a task** (ADR-0069). A round commits locally and asks for its one push at the end, through the
  fence. A combined update never pushes.
- **One card per dependency PR.** Today that means 18 cards, and each merge on GitHub starts its own CI run. One card
  covers the whole set, and one combined update per group needs one CI run.
- **Finding dependency PRs by title.** The live titles have at least six shapes, and a human can title a PR "bump X".
  The author, the branch prefix and the labels are facts.
- **Merging the bot branches into one local branch.** A local merge also needs fresh approval (ADR-0081). The
  combined update sets the versions with the package manager instead.
- **Grouping in the `dependabot.yml` of each project as the answer.** Some live PRs are group PRs already, and the
  pile is still 18. The config change needs a push and a CI run in each repository. A project can still group its
  updates, and the card works over the PRs that exist.
- **Links by branch ancestry.** A commit list is exact. Ancestry needs local objects and a guess of the base branch.
- **A separate queue for rounds** (a broker or a new queue table). The todo queue (ADR-0008) is durable already. One
  transaction and a unique index give exactly-once rounds without a second source of truth.
- **Storing the text of PR events.** A row needs only the key, the kind, the author and the state. Third-party text
  goes only into the brief of the round.

## Consequences

- **At the reload, with every switch off,** the ledger migrates, and only the fence changes behavior. A worker's
  `gh pr create`, `gh pr comment` or `gh issue comment` now asks the operator, and an autonomous path is denied. A
  skill that keeps its work in GitHub issues now asks before each write.
- **Every order in a git folder has run heads.** The W1 readers of the two columns keep their results, and plan T4
  adds a test per reader. W6 reads the run heads too.
- **Durable data.** Ledger v21 (spec §12; W3 was built before W4 and W5, so it took the next free version) adds `pr_links`, `pr_events`, `project_todos.pr_link_id` and `pr_round`
  with the unique round index, and an index on `outcomes.head_sha`. It is frozen once shipped.  One reader (`readPrCfg`) reads the `pr.*` config, and
  each key is restart-gated.
- **New attention kinds.** `dep_updates` and `pr_comment_withheld` are housekeeping. `pr_round_blocked`,
  `pr_diverged` and `pr_paused` need the operator (ADR-0065). Each kind has AR and EN text. In the AR console, PR
  numbers, versions, counts, hours and dates are LTR isolates. An RTL render test covers the dependency sheet and the
  notice line.
- **Neo still publishes nothing.** Every push, merge, PR creation, comment, review and label stays an operator action
  with fresh approval. An agent PR exists only after the operator approves its push and its creation, or opens it by
  hand. Then the scan links it.
- **The dependency pile becomes at most one card per cron fire,** and at most one combined update per group. The bot
  PRs stay open on GitHub until the combined branch reaches the base branch, or until the operator merges or closes
  them.
- **The rollout is the operator's** (spec §17): dependency updates first, then links, then reactions in observe mode,
  then live, then `forkOwner` only if the probe passed.
- **Known limits.** The fence is defense in depth (ADR-0080): a script, another HTTP client and a Codex shell call
  are outside its parser. An edited comment is not delivered again, because its key is its id. A rebased or squashed
  branch does not link by itself, so the operator adopts it. A stop between the notice claim and the send can repeat
  one notice. While Codex is the worker SDK, PR-lane rounds wait.
- **Built is not live** (ADR-0054). The last task of the plan records the build commit in the status line.

## Atomic recording of run boundaries (2026-12-20)

A second SQLite reader could see a new order before its initial Git facts or a
resumable SDK session before its outcome. Canonical interactive and dispatched
orders now commit the start facts with the initial order. At completion the
session, outcome and available end facts become visible together. A failure to
store the required order, todo link or result rolls back its transaction.

Read Git before taking the write lock. Git and verification observations remain
best effort. A verified HEAD wins for the stored result, while commit attribution
receives the actual observation from that folder. Each private workspace retains
its own launch transaction and supplies its own reader at completion. The engine
never substitutes a host observation when the private reader is unavailable.
SQLite durability settings stay unchanged.
