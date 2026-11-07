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

## Approved, still to build (in this order)
3. W3 narrowed — `…-wcca-w3.md` (ADR-0097 not written yet; its spec rows show `done` because of gated words).
4. W7 rest — spec approved; plan file not written (build from spec §23).
5. W5 hosts — waits for W4 (plan prerequisite 1).
Not written: W4 spec/plan/ADRs (planner research done; resume it), W6.

## Waiting on the operator
- Reload (roadmap step 11) — makes everything above live. Then: boot head = newest commit, ledger v20,
  `/gated` empty, `/verify policy neo` + Accept; the observe week (step 12) starts.

## Gotchas
- Commit only your own files; split shared files with `git apply --cached <patch>`.
- Verify in `/tmp/neo-verify` (`/tmp/neo-vscripts/verify.sh`), never in the shared tree. Remove the worktree at the end.
- Writing a big plan file holds the whole run at the plan gate: build first, write designs last.
- Full-suite loop-gate/loops failures under load pass when re-run alone.
