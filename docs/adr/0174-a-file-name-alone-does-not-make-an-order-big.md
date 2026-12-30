# ADR-0174: a file's name alone does not make an order big

**Status:** accepted (2026-12-29). Amends ADR-0072 (decision 5, the upgrade guard).

## Context

Operator order, 2026-12-29: "loosen the big plan, lot of easy task are switched to big plan".

The cause was the word rules (money, auth, secrets, prod, deploy, migration). They matched the words of any
file's path or name. So a test or a screen called `DashboardTrialBalance.test.tsx` or `FundsCommission` moved a
standard order to big ("touches money"). The ledger holds 104 past size moves. Among them: big/money 24,
big/prod 15, big/auth 12, big/deploy 11 and big/secrets 8.

## Decision

1. **`sizes.guard.noWords`** is a new list of globs. A matching path meets the rules by `paths` and `names` only,
   never by `words`. It still counts in the file, line and service limits. The defaults are:
   - test files: `**/*.{test,spec}.*`, `**/*_test.*`, `**/test_*.py`, `**/{test,tests,__tests__,e2e,testdata}/**`
   - views and styles: `**/*.{tsx,jsx,vue,svelte,css,scss,sass,less}`
   - translation catalogues: `**/{i18n,locales}/**/*.json`
2. **Sessions.** The word `sessions?` STAYS in the auth words. A source file with "session" in its path or name,
   including an agent-session file such as `session-status.ts` or `session-runner.ts`, still moves up. Tests and
   screens do not, because `noWords` covers them.
3. **Infrastructure.** The deploy path `**/infrastructure/**` becomes `infrastructure/**` (the root folder only).
   A code layer called `infrastructure` in a DDD project is not deploy config.
4. **The chief of staff's guide** (`SIZE_GUIDE`) says that a text, layout or style change on a money or login
   screen is not big.

Unchanged: backend money and auth code (session code too), migrations, `.env` and key files, compose, CI and
Dockerfiles, and prod commands (`ssh`, `scp`) still move an order to big. Review voting (`riskRulesHit`) still
matches words on all files.

## Alternatives rejected

- **Remove `sessions?` from the auth words** and match login-session files by folder and file name only. It let
  real sign-in code skip the plan and review voting, such as `desk_session_mark.go` and `sessionInterceptor.ts`.
- **Exempt test files only.** The source screen with the same name trips the guard next.
- **Add the paths to `guard.ignore`.** It drops them from the limits, and it skips the path rules that are not
  `always`, such as migrations.
- **`except` on each rule.** It also drops path and name hits, such as `tests/.env`, and it changes review voting.
- **An AI judge of "is this change easy".** It adds cost and delay. ADR-0072 rejected it.
- **Raise the limits.** They are not the cause: 4 of the 104 moves were file counts over the big line.

## Consequences

- This changes ADR-0072 acceptance rows: `PaymentMethodPicker.tsx` and `RolePicker.jsx` were listed as big and
  are now not. It also replaces the ADR-0072 consequence about a label fix in `PaymentMethodPicker.tsx`.
- A test, view or translation file can still move an order up: by a `paths` or `names` rule (`tests/.env`, a
  file under `**/migrations/**`), or by the limits.
- **Accepted risk:** logic inside a `.tsx` or `.jsx` file (a client-side price sum, a Next.js server action) no
  longer moves the order up by the words in its path or name. Server checks stay the real control. The security
  scan and the operator's `/full` still apply.
- **Accepted risk:** a quick order that now stays quick is below `review.minSize`, so it gets no independent
  review. Before, the move to big added one. A `no_change_needed` claim still gets a review.
- **Not solved (the operator's decision):** a prod `ssh` command moves an order to big, even for a read-only
  check. The rule sees only the first 4 words and cannot tell a read from a write. (Solved later for plain
  read commands: ADR-0175.)
- **Accepted cost:** an easy order on an agent-session source file (such as `session-status.ts`) still moves to
  big.
- **Replay of the ledger (2026-12-30):** of 59 past moves to big that a file caused, 33 no longer move on that
  file. An order can still move on a later file. The command-caused moves (mostly prod `ssh`) do not change.
