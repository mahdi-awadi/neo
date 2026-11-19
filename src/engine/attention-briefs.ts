/** One brief template per attention kind (ADR-0018, spec §7 "one tap → todo"): the facts, the URL and
 *  the definition of done the worker gets when the operator taps `→ todo` on an item. Data, not
 *  code paths: a new kind adds one entry (a test checks every producer kind has one, with a size). */
import type { AttentionRow } from "./ledger";
import type { OrderSize } from "./order-size";
import { noteDetail } from "./project-notes";
import { factsOf } from "./attention-facts";

interface BriefTemplate {
  /** What to do, one line. `{title}` is the item's title. */
  task: string;
  /** When the work is done. */
  doneWhen: string;
  /** The todo's size (ADR-0072, spec §9): routine git chores are quick, fixes standard, security, a
   *  request from another project, an issue and Neo's own services big. `sizes.attention` overrides it. */
  size: OrderSize;
}

export const ATTENTION_BRIEFS: Record<string, BriefTemplate> = {
  // The weekly trace review (plan v2 L.6): a pattern over the week's failed, slow or costly orders, with its evidence.
  trace_pattern: {
    size: "standard",
    task: "The weekly trace review found a pattern in this project: {title}. Check the cited todos, then do the proposed order below if the evidence holds.",
    doneWhen: "the pattern's cause is fixed or guarded by a check, or the evidence is shown not to hold",
  },
  approval_stuck: {
    size: "standard",
    task: "An approval has been pending a long time in this project: {title}. Find what the worker was trying to do and finish it another way, or report why it needs that approval.",
    doneWhen: "the blocked step is done or explained, and nothing waits for an approval",
  },
  dispatch_spinning: {
    size: "standard",
    task: "A dispatch in this project repeated itself with no new commit or note: {title}. Find why it loops, fix the cause, and finish the step.",
    doneWhen: "the step is finished and committed, or the reason it cannot be is written down",
  },
  queue_paused: {
    size: "standard",
    task: "This project's todo queue has been paused for a long time: {title}. Find why it was paused (usually a failed todo), fix that, then resume the queue with the todo tool.",
    doneWhen: "the cause is fixed and the queue runs again",
  },
  thread_failed: {
    size: "standard",
    task: "A thread failed in this project: {title}. Read what failed, fix it, and finish the work it was doing.",
    doneWhen: "the work of that thread is done, tested and committed",
  },
  thread_waiting: {
    size: "quick",
    task: "A thread in this project has waited a long time: {title}. Find what it waits for (a decision, an approval) and either finish it or state the one question the operator must answer.",
    doneWhen: "the thread is no longer waiting, or the open question is stated clearly",
  },
  decision_stale: {
    size: "quick",
    task: "A decision has been open a long time: {title}. Collect the facts the operator needs to decide (options, cost, risk, your recommendation) in one short message.",
    doneWhen: "the operator has one short message with the options and a recommendation",
  },
  ctx_window_suspect: {
    size: "standard",
    task: "The engine measured an impossible context % (over 100) in this project: {title}. Find which context window the engine used for this model and why it is wrong.",
    doneWhen: "the window used for this model is correct, or the cause is reported",
  },
  dirty: {
    size: "quick",
    task: "Work was left uncommitted in this project: {title}. Review the changes: commit what is finished and green, revert what is not wanted, and say what was left and why.",
    doneWhen: "`git status` is clean, or every remaining change is explained",
  },
  // Project notes (ADR-0043): {from} is the sender project, {id} the note number.
  note_finding: {
    size: "standard",
    task: "Project {from} found something this project owns (note #{id}): {title}. Check it against the code; if it holds, fix the cause and commit.",
    doneWhen: "the finding is fixed, tested and committed, then `project_notes resolve id={id} how=fixed commit=<sha>` — or `how=not_needed` with the reason when it does not hold",
  },
  note_request: {
    size: "big",
    task: "Project {from} asks this project to do work (note #{id}): {title}. Do it when it fits this project's rules; otherwise say why not.",
    doneWhen: "the work is done, tested and committed, then `project_notes resolve id={id} how=fixed commit=<sha>` — or `how=not_needed` with the reason",
  },
  note_fyi: {
    size: "standard",
    task: "Project {from} sent this project information (note #{id}): {title}. Update what it affects here (code, docs, notes).",
    doneWhen: "what the note affects is updated and committed, then `project_notes resolve id={id} how=fixed commit=<sha>` — or `how=not_needed` with the reason",
  },
  // Skillify (ADR-0044): the same task given to this project again and again, with no tool that fits.
  skillify_repeat: {
    size: "standard",
    task: "The operator gave this project the same kind of task again and again: {title}. Read those past todos and how they were done. Write the steps down once: as a skill in this project's `.claude/skills/`, or, when other projects would use it too, send Neo a `project_notes` request for a shared recipe card.",
    doneWhen: "the skill is committed in this project, or the recipe request is sent to Neo, and the item names which",
  },
  // Incidents (WCCA W2, ADR-0086): the worker gets the incident's own brief on `→ todo`; these templates serve the generic path.
  incident_no_todo: {
    size: "standard",
    task: "An error keeps happening and nobody is fixing it: {title}. Find the cause first (record it with the cause tool), write a regression test that fails before your fix, then fix it.",
    doneWhen: "the fix is verified (`ready`) with a regression test",
  },
  incident_reopened: {
    size: "standard",
    task: "An error came back after its fix: {title}. Find the cause first, since the first fix did not hold; write a regression test that fails before your fix, then fix it.",
    doneWhen: "the fix is verified (`ready`) with a regression test",
  },
  incident_stuck: {
    size: "standard",
    task: "The error sweep gave up on this error after its attempts: {title}. Find the cause first (say so if it is in another project), write a regression test that fails before your fix, then fix it.",
    doneWhen: "the fix is verified (`ready`) with a regression test",
  },
  // GitHub (ADR-0059): `{name}` placeholders are the item's facts (attention-facts.ts).
  pr_open: {
    size: "standard",
    task: "Review PR #{pr} in this project ({prTitle}). Read its diff, its CI and what it changes. A dependency update: merge it when CI is green and the app builds and its tests pass, else close it with the reason. Any other PR: review it, then merge it or comment with what must change.",
    doneWhen: "PR #{pr} is merged, or closed or commented with a stated reason",
  },
  dep_updates: {
    size: "standard",
    task: "Put the open minor and patch dependency updates for branch {base} in this project on one new local branch, install, run the type check and the tests, and fix what breaks. Commit locally; never push or merge on GitHub (that needs the operator's fresh approval).",
    doneWhen: "one local branch holds the updates with green checks, or a stated reason why an update cannot be taken",
  },
  pr_review_requested: {
    size: "standard",
    task: "PR #{pr} waits for your review ({prTitle}). Read the diff, run its tests, and post a review: approve, or request changes with the reasons.",
    doneWhen: "the review of PR #{pr} is posted",
  },
  ci_failed: {
    size: "standard",
    task: "CI workflow {workflow} failed on branch {branch}. Read the failing run's log, find the root cause, fix it with a test, and commit the fix.",
    doneWhen: "the cause is fixed and committed, and {workflow} passes on {branch}",
  },
  issue_open: {
    size: "big",
    task: "Issue #{issue} is open for this project ({issueTitle}). Reproduce it, fix the cause with a test and commit, or explain why it should be closed.",
    doneWhen: "issue #{issue} is fixed and committed, or the reason to close it is written down",
  },
  dependabot: {
    size: "standard",
    task: "Dependabot alert #{alert} ({severity}): {summary}. Update the dependency to a fixed version, run the tests and commit; or show why the alert does not apply here.",
    doneWhen: "the dependency is updated and committed, or why it does not apply is written down",
  },
  code_scanning: {
    size: "big",
    task: "Code scanning alert #{alert}: {summary}. Check it against the code. If it is real, fix it with a test and commit; if it is a false positive, say why.",
    doneWhen: "the finding is fixed and committed, or shown to be a false positive",
  },
  secret_scanning: {
    size: "big",
    task: "A secret leaked in this repository (alert #{alert}, {secretType}). Remove it from the code and the config, and tell the operator to rotate it. Never print the value.",
    doneWhen: "the secret is out of the code and the operator was told to rotate it",
  },
  // Git (ADR-0059).
  unpushed: {
    size: "quick",
    task: "Branch {branch} is {ahead} commit(s) ahead of {upstream}. Check the commits are finished and the tests are green, then push them.",
    doneWhen: "{branch} is pushed, or why it must not be pushed yet is written down",
  },
  no_upstream: {
    size: "quick",
    task: "Branch {branch} has no upstream on the remote. If its work is wanted, push it; if it is merged or abandoned, delete it. Say which, and why.",
    doneWhen: "{branch} is pushed or deleted, with the reason",
  },
  stale_branch: {
    size: "quick",
    task: "Branch {branch} has had no commit for {days} days and is not merged into {base}. Find out what it holds: merge it if it is finished, finish it if it is close, or delete it if it is abandoned. Say which, and why.",
    doneWhen: "{branch} is merged, finished or deleted, with the reason",
  },
  drift: {
    size: "standard",
    task: "{branch} is {ahead} commit(s) ahead of {base}. Check those commits are ready, then merge {branch} into {base}, or say what blocks it.",
    doneWhen: "{base} has the commits, or what blocks the merge is written down",
  },
  worktree: {
    size: "quick",
    task: "The worktree {path} has been idle for {hours}h. If its work is committed and merged, remove it (git worktree remove); otherwise commit the work or say what is left in it.",
    doneWhen: "the worktree is removed, or what is left in it is committed or explained",
  },
  // The task history and the snapshot backup (ADR-0067): Neo's own engine; `{step}` is what the operator
  // or a worker does (history/services.ts operatorStep).
  history_off: {
    size: "big",
    task: "Meaning search over Neo's task history is off ({service}: {reason}). The step: {step}. Do the part a worker may do (check the service, the config names, the logs; never print a key), and tell the operator exactly what is left for them (a reload, an ops request). Do NOT restart or reload Neo.",
    doneWhen: "meaning search is on again (`bun tools/history/admin.ts status` shows both services up), or the operator has the one step left for them",
  },
  history_degraded: {
    size: "big",
    task: "Neo's task history service {service} has been down or slow ({reason}) for a long time. The step: {step}. Find why it does not answer and bring it back without touching other projects' services. Do NOT restart or reload Neo.",
    doneWhen: "`bun tools/history/admin.ts status` shows {service} up, or the cause and the fix are reported",
  },
  backup_failed: {
    size: "big",
    task: "The snapshot backup of {path} failed ({reason}). Read docs/backup.md and the reason, fix the cause (free space, a corrupt source, a timeout), and check that the next snapshot works.",
    doneWhen: "the cause is fixed and a new snapshot passes its integrity check, or what blocks it is reported",
  },
  // An unattended run changed an instruction or memory file the governor could not see (ADR-0094).
  instruction_changed: {
    size: "standard",
    task: "Review the change to {paths} made during {launch} on {date}; keep it, or restore it from git; report which.",
    doneWhen: "the change is kept or restored from git, and the result says which",
  },
  restart_gated: {
    size: "big",
    task: "Neo has changes that are built but not running: {title}. Check the change is ready (tests and types green on the branch), then list what a restart activates. Do NOT restart or reload Neo.",
    doneWhen: "the list of what a restart activates is ready for the operator",
  },
  // Catalogue (W6 §10.4): the project's own neo.yaml, or its graph, needs a fix in the repository. Nothing is pushed.
  catalog_invalid: {
    size: "quick",
    task: "The neo.yaml of {project} cannot be used: {reason}. Fix the file against the Backstage subset in docs/changesets.md and commit it on the base branch. Do not push.",
    doneWhen: "neo.yaml parses without an error and the fix is committed",
  },
  catalog_ignored: {
    size: "quick",
    task: "The neo.yaml of {project} names {count} fields that Neo never reads (environments, hosts, deploy rules, migrations). Remove them: those come from the engine config only. Commit the change; do not push.",
    doneWhen: "neo.yaml names no ignored field and the change is committed",
  },
  catalog_dangling: {
    size: "quick",
    task: "{project} refers to {ref} in its neo.yaml, which is not a project folder and not an API that an accepted project provides. Correct the reference, or add the missing entry to the project that should provide it. Commit; do not push.",
    doneWhen: "the reference resolves, or it is removed, and the change is committed",
  },
  catalog_cycle: {
    size: "standard",
    task: "{project} is on a dependency cycle in the project graph: {path}. Find which dependency in neo.yaml is not real and remove it. Commit; do not push.",
    doneWhen: "the cycle is gone from the graph and the change is committed",
  },
  compat_unchecked: {
    size: "standard",
    task: "{project} consumes an API but has no consumer-side contract check for it, so Neo cannot tell whether a provider change breaks it. Add a check with side \"consumer\" to .neo/checks.json that tests this project against {name}'s contract (see docs/changesets.md). Commit; do not push.",
    doneWhen: "a consumer-side contract check covers {name} and the change is committed",
  },
  // docs-audit findings (W4 §11.4): `→ todo` makes a docs todo. {title} is the finding in plain words, {path} the file.
  docs_claude_md_long: docsBrief("quick", "Shorten {path}: move detail into docs it links to and keep the rules a session needs"),
  docs_rule_unscoped: docsBrief("quick", "Add a `paths:` list to the front matter of {path} so the rule loads only where it applies"),
  docs_adr_supersede_unmarked: docsBrief("standard", "Fix the ADR status lines so the supersede chain is true in both directions ({path})"),
  docs_adr_number_duplicate: docsBrief("standard", "Give each ADR in {path} its own number and fix every link that names the old number"),
  docs_link_missing: docsBrief("quick", "Fix the link in {path}: restore the target or remove the link"),
};

/** One docs-audit brief: the fix, and the audit that proves it. */
function docsBrief(size: OrderSize, fix: string): BriefTemplate {
  return {
    size,
    task: `The docs audit found a problem: {title} ${fix}. Change only docs, no code.`,
    doneWhen: "the docs audit no longer reports this finding, and the change is committed",
  };
}

/** A list of paths for a brief: control characters (newlines too) and quote marks removed, each path quoted. */
function quotedPaths(list: string, more: number): string {
  const one = (s: string): string => `"${s.replace(/[\u0000-\u001f\u007f\u2028\u2029"]/g, " ").trim()}"`;
  return list.split(", ").map(one).join(", ") + (more > 0 ? ` and ${more} more` : "");
}

/** The todo brief for an item: its template, the facts and the URL. Undefined: no template (the
 *  test makes that impossible for a known kind). */
export function attentionBrief(
  row: Pick<AttentionRow, "kind" | "title" | "detail" | "url" | "project"> & Partial<Pick<AttentionRow, "id" | "source" | "fromProject" | "key" | "facts">>,
): string | undefined {
  const t = ATTENTION_BRIEFS[row.kind];
  if (!t) return undefined;
  // `{title}`, `{from}`, `{id}`, then the item's facts by name (ADR-0059); a fact the item does not have reads "?".
  const facts = factsOf({ kind: row.kind, key: row.key ?? "", title: row.title, facts: row.facts });
  // One pass, so a filled value (a title holding "{lang}") is never scanned again.
  const values: Record<string, string | number | undefined> = { ...facts, title: row.title, from: row.fromProject ?? "?", id: row.id ?? "?" };
  // The paths come from a run that may have been steered by hostile text: each is one quoted token, on one line.
  if (row.kind === "instruction_changed" && typeof facts.paths === "string") values.paths = quotedPaths(facts.paths, typeof facts.more === "number" ? facts.more : 0);
  const fill = (s: string) => s.replace(/\{([A-Za-z]+)\}/g, (_, k: string) => (values[k] !== undefined && values[k] !== "" ? String(values[k]) : "?"));
  const lines = [fill(t.task)];
  if (row.source === "note") {
    // A note keeps its body and refs as JSON: the brief gets them as plain facts.
    const d = noteDetail(row);
    if (d.body) lines.push(`Facts: ${d.body}`);
    if (d.refs.length) lines.push(`Refs: ${d.refs.join(", ")}`);
  } else if (row.detail) lines.push(`Facts: ${row.detail}`);
  if (row.url) lines.push(`Link: ${row.url}`);
  lines.push(`Done when: ${fill(t.doneWhen)}.`);
  return lines.join("\n");
}
