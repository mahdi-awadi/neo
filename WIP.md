# WIP — 2026-11-06 evening (todo #1195: execute the roadmap)

Source of truth: `docs/superpowers/plans/2026-11-06-neo-status-and-roadmap.md` (operator accepted every recommendation).

## Done on `dev` (local, not pushed; live at the next reload)
- Step 1/2: the reload made `f41c805` live (W0, W1, W2, ADR-0088).
- Step 3: handed to main (note #890): close stale cards, re-send gold #1189/#1190. #889 withdrawn (D3/D4 answered).
- Step 5 `d0ca888` Approve & build does one thing · Step 6 `0ddc4fd` console sessions can ask (its telegram.ts
  carries step 5's one line; d0ca888 completes it) · Step 8 part 1 `af0b3f1` green tsc + size tests (`/tmp/.git`
  removed, file-kind.ts) · Step 9 `5cbcaf3` W2 T30 loops may ask · Step 10 `0d2351c` `.neo/checks.json` +
  `5542848` loops not starved by an idle session · Step 15 `0396c63` docs pass (ADR-0067 dup → 0089).
- Machine-local `config.json` (read at boot): `verify.projects.neo.mode=observe`, `noProgress`, `verbatimOrder`,
  `loops.askOperator`, `bisect.guard` on. Backup: `/tmp/neo-vscripts/config.json.bak`.
- Checkpoint on clean HEAD (worktree `/tmp/neo-verify`): tsc clean; full suite 4483 pass / 28 fail under load 31,
  all failing files pass alone except the known preamble test and console-sizes e2e.

## Waiting
- Todo #1194 (configurable limits): its plan `2026-11-06-remove-fixed-task-limits.md` awaits approval; its
  half-done edits are UNCOMMITTED in config.ts, dispatch.ts, session-runner.ts, consult.ts, pipeline.ts, ingress.ts,
  worker-env.ts, worker-profile.ts (tree tsc is red until it lands). Never commit or undo them here.
- Step 8 part 2 (preamble ≤ 6,500) needs dispatch.ts → after #1194 lands.
- Designs being written (planners): steps 4 (ADR-0092), 7 (0093), W7.5 (0094); W4 (0090/0091, v21); W5+W6.1
  (0095/0096, v22); W3 narrowed (0097, v23); W6 rest (0098, v24); W7 rest (0099/0100, v25). Big plans → approval.
- Step 11: the second reload (after step 10's config) — operator; then `/verify policy neo` + Accept.
- Step 12: the observe week (daily numbers).

## Approved by the operator, to build in this order (each after decision #32cded7e)
1. Shell folder — plan `2026-11-06-shell-folder-paths.md` (todo #1200, this run).
2. Customer brief fence — spec + plan `2026-11-06-customer-brief-fence.md` (file ADR-0093 from its appendix first).
3. W3 narrowed — spec + plan `2026-11-06-wcca-w3*` (operator approved it ahead of W4/W5; ADR-0097 not written yet).
   Its plan/spec rows show `done` with 0 steps: a gated-word false "done" (ADR-0035) — tick from the spec.
4. W5 hosts — spec `2026-11-06-wcca-w5-hosts.md` (ADR-0095/0096 in its appendix).
5. W7 rest — spec `2026-11-06-wcca-w7-index-the-why.md` approved too (its plan file is not written; build from §23).
6. W7.5 protected instruction files — spec `2026-11-06-protected-instruction-files.md` approved (builds after
   the shell folder; file ADR-0094 from its appendix first). Not written: W4 files, W6, ADR-0097, W7 plan.

## Decision open
- #32cded7e: finish / throw away / keep the half-done #1194 limits edits (its plan card shows dropped).
  Recommended: finish. The shell-folder plan builds after #1194 lands (session-runner.ts overlap).

## Gotchas
- Commit only your own files; for dispatch.ts stage hunks with `git apply --cached <patch>`.
- Verify each step in `/tmp/neo-verify` (`/tmp/neo-vscripts/verify.sh`), never in the shared tree. Remove the
  worktree (`git worktree remove /tmp/neo-verify`) when the order ends.
