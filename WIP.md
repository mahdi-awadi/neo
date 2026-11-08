# WIP — 2026-11-06 night

Source of truth: `docs/superpowers/plans/2026-11-06-neo-status-and-roadmap.md` (operator accepted every recommendation).

## Done on `dev` (local, not pushed; live at the next reload)
- Roadmap steps 5, 6, 8 (both parts: preamble 6,493 < 6,500 in `cba92ca`), 9 (W2 T30), 10, 15: `0ddc4fd`…`0396c63`.
- #1194 no fixed limits (operator: "Finish it now"): `16e4b8d`, `fb1b6dc`, `7882ff3`, `4e216b0`, review fixes `cba92ca`.
  The installed security kit (~/.claude/security) changes only when `bun tools/security/install.ts` runs (operator).
- Step 4 shell folder (ADR-0092): `41a44fd`, `bd5370c`, `1dd3935`, review fixes `15e3282`, `d2e643f`.
- Designs committed: `7c405d0` (steps 4, 7, W7.5, W5, W3, W7 spec), ADR-0095/0096 filed `133d5d8`.

- Step 7 customer brief fence (ADR-0093): `55ab552`, `c151036`, `024aba6`, review fixes `4747dba`. Customer sessions
  need the OS sandbox: this host lacks `bubblewrap` and `socat` (dnf has both) — operator step; until then customer
  work with tools is refused (fail closed).
- W7.5 protected instruction files (ADR-0094): `939ab1b`, `d9c984b`, review fixes `6399699`, `1841e3c`, `a6b01fc`,
  `a2eea9d`. Trade-off: an autonomous todo waits until the operator's open session in that folder closes.

- W3 own the PR, narrowed (ADR-0097, ledger **v21**): `751a5f0`…`ae41875`, docs/e2e `d0622e0`, review fixes `5589650`
  (gh -R fence — also live today), `8ff3cc1`. Full suite 5199 pass / 0 fail. Both PR loops are observed and off by
  default. A W1 fix `f6a7cbe` (instruction check never crashes a run with no folder).

## Approved, still to build (in this order)
4. W7 rest — spec approved; plan file not written (build from spec §23).
5. W5 hosts — waits for W4 (plan prerequisite 1); its migration takes the next free version (v22 if built next).
Not written: W4 spec/plan/ADRs (planner research done; resume it), W6.

## Waiting on the operator
- Reload (roadmap step 11) — makes everything above live. Then: boot head = newest commit, ledger v20,
  `/gated` empty, `/verify policy neo` + Accept; the observe week (step 12) starts.

## Gotchas
- Commit only your own files; split shared files with `git apply --cached <patch>`.
- Verify in `/tmp/neo-verify` (`/tmp/neo-vscripts/verify.sh`), never in the shared tree. Remove the worktree at the end.
- Writing a big plan file holds the whole run at the plan gate: build first, write designs last.
- Full-suite loop-gate/loops failures under load pass when re-run alone.

## Operator order 2026-11-07: finish W7 → W4 → W5 → W6 → console card actions, non-stop, no questions
Spec task lists are the progress record (ticks). Helpers: `/tmp/neo-vscripts/gate.sh "<files>" "<tests>"` (GATE OK before
each commit; the verify worktree is shared, so one gate at a time). Bun's `--timeout` never stops a sync loop: watch
for test runs with high CPU or long elapsed time.
- W7 DONE 1b333c2 (ledger v22; review fixes ab2833c, 1b333c2). Leftovers: scheduler tick of memory-tidy not
  single-flight; RTL checks are unit-level.
- W4 DONE 0cd3b47 (ledger v23; review fixes f8f7bef, 0cd3b47; K.5 Codex probe unanswered, default kept). With
  bgWaitCeilingMs 0 (operator default) a never-ending background task can hold a dispatch open.
- W5 (ledger v24): T1-T30, T32 done; policy fail-closed ca05ae7; review fixes A1/A2 088c5a6 (full suite 6936/0). In
  flight: T31 harness + shim review fixes (#2, #8, #9, #10, #15, #17, #22, #24) in one helper. Open after it: web
  deploy-render card text (`deploy.card.databaseUnknown` + backup/rollback strings); boot report of writeKnownHosts'
  skipped list; sdk-notes NEO_ENV probe note; ADR-0070/0076 superseded notes; agent/CLAUDE.md deploy tools line; then
  tick T31, T33.
- W6 (ledger v25): design approved by the operator 2026-11-08. T1-T4, T6, T7, T9-T11 committed by 5e88f9b. In flight:
  T5, T8. Next G (T12-T16), W (T17-T22), D (T23-T25). Ownership: spec §17.
- Then: console card actions (ADR-0102 plan), any remaining unticked roadmap code step, final report.

## Roadmap build finished on `dev` (2026-11-08) — built, not live; nothing pushed
W7, W4, W5 (T1-T33), W6 (T1-T25), console card actions (Tasks 1-11, ADR-0102), W2 T31/T32 (ADR-0087). Ledger code at **v27**; the
live ledger migrates only at the operator's reload. Waiting on the operator: the reload; `bubblewrap` + `socat`;
`bun tools/security/install.ts`; any push; the observability stack, which is off by default (`prodTelemetry` stays `never`).
Final gate on `d51dda1`: tsc clean, 7,635 pass, 0 fail, harness 5/5. The push scan exits 1 on 9 high DS-0002 findings in the
gitignored clone `agent/desks/research/_ext/cf-computer/` (trivy scans the whole folder, not only tracked files): not branch
code, operator decides, and the pre-push scan blocks until then. Before `prodTelemetry: "redacted"`: read the ADR-0087 limit.

## Customer email gateway plan (2026-06-20) — operator: KEEP IT WAITING (decision #d26e6934, 2026-11-07)
- All build steps are ticked (33). Left: Worker deploy + route, container behind Traefik + Neo restart, live email e2e — all publication/deploy, need fresh operator OK. Parked until the operator reopens it (Phase 3b later; reload and sandbox tools first). Do not act on it.
