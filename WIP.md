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

## In flight at abort (2026-11-07)
- W7 T1-T6 implementer was running (ledger v22, reuse run-heads.ts); its edits are UNCOMMITTED and unverified. Resume: check `git status`, verify in /tmp/neo-verify, commit green work, tick spec §23.

## Customer email gateway plan (2026-06-20) — operator: KEEP IT WAITING (decision #d26e6934, 2026-11-07)
- All build steps are ticked (33). Left: Worker deploy + route, container behind Traefik + Neo restart, live email e2e — all publication/deploy, need fresh operator OK. Parked until the operator reopens it (Phase 3b later; reload and sandbox tools first). Do not act on it.
