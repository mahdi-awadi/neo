# Security scan scales to what the change touches (ADR-0024 amendment 2026-11-26)

Operator order: "update the security scan in neo and waselni to do the necessary for each task, not
the whole scan for each task." Rule kept: a NEW high or critical finding blocks.

Design note: this is a small, single-seam change, so no separate `planner` run. Design and review
are done by the lead plus one advisor review. Term added to CONTEXT.md: **Scan scope**.

## Findings that shaped this (checked in code)

- The engine's own security signals (`verify-hub.ts`, `main-workspace-security.ts`) run `scan.sh file|staged`
  only: already narrow. This host has `pushScan: "off"` (operator's setting, not changed here).
- The per-task deep scan is the worker or plan step `/security-scan` (global rule: "input-handling
  work" reads as almost any task). `/security-scan` stays always-deep (operator rule). So the
  scope is decided BEFORE it: a new cheap `scan.sh scope` mode, and the worker rule says run
  `/security-scan` only when it prints `deep`.

## Problem

`pushScan` unset means `deep`: every layer (osv, trivy, hadolint, gosec, project security tests) on
every push, even for a text or style change. The only way to avoid it is `quick` or `off`, which are
blind to dependency and Dockerfile changes. The write-time and pre-commit layers are already narrow
and stay as they are.

## Decision

New push level **`auto`**, the default when `pushScan` is unset. The scan reads what the pushed
commits changed and picks `deep` or `quick` itself (a **Scan scope**). `deep`, `quick`, `off` and
`NEO_PUSH_SCAN=deep` keep their meaning. A value that is not one of these still means `deep`.
A missing or unreadable `host.json` stays `deep` (ADR-0039: unknown host = strict); only a readable
file with no `pushScan`, or `"auto"`, means `auto`. `scan.sh scope <repo> [range]` prints the verdict
(`deep|quick` + reasons) and does no scanning; the worker rule uses it. The classifier is one small TypeScript module, `tools/security/scope.ts`, called by `scan.sh`.

Rejected:
- Keep `deep` as the default and ask workers to set `quick` per task: a worker could lower the scan
  (the environment may only raise it), and it relies on a prompt, not code.
- Default `quick`: misses a new vulnerable dependency, a Dockerfile or workflow change.
- AI picks the scope: a code check on file names and added lines is cheap, repeatable and fails closed.

## Interface

`classifyScope({ paths: string[], addedLines: string }) -> { level: "deep" | "quick", reasons: string[] }`

CLI (what `scan.sh` calls): `bun scope.ts <paths-file> <diff-file>`. `paths-file` is NUL-separated
repo paths. `diff-file` is the added lines of the pushed commits (`git log -p -U0`).
Output: line 1 is `deep` or `quick`; each next line is one reason (a path or a pattern name, no
file content and no secret value). Any error, a missing file or bad output: `scan.sh` uses `deep`.

## Rules (deep when ANY holds)

1. A changed path is a dependency manifest or lockfile (`package.json`, `bun.lock*`,
   `package-lock.json`, `go.mod`, `go.sum`, `requirements*.txt`, `pyproject.toml`, `Cargo.*`,
   `Gemfile*`, `composer.*`).
2. A changed path is a Dockerfile, `*.dockerfile`, a compose file, `.github/workflows/*`,
   `.security/config.json`, anything under `tools/security/`, a `.env*` file, a key or cert
   (`*.pem`, `*.key`), or under `migrations/`.
3. A changed code file (not text, style, locale, docs or image) has a path word for a sensitive
   area: `auth*` (not `author`), `login`, `logout`, `oauth`, `jwt`, `passw(or)d`, `payment`, `pay`,
   `billing`, `checkout`, `wallet`, `refund`, `upload`, `credential`, `secret`, `crypto`,
   `permission`, `rbac`, `acl`.
4. An added line in a code file holds an input-handling or sink pattern: `eval(`, `new Function(`,
   `child_process`, `Bun.spawn`, `Bun.$`, `innerHTML`, `dangerouslySetInnerHTML`,
   `insertAdjacentHTML`, `req.body|query|params`, `request.json(`, `formData(`, `Bun.serve(`,
   a route registration (`app|router.get|post|put|patch|delete(`), `jsonwebtoken|bcrypt|argon2|
   crypto.subtle|createHash|randomBytes`.
Otherwise `quick`. Test files (`tests/`, `*.test.*`, `*.spec.*`, `*_test.go`) never match rule 3 or 4 (semgrep and
gitleaks still scan them in quick). Text, style, locale, docs and image files (`.md .txt .css .scss .less .svg`
images, `locales/`, `i18n/`, `docs/`) never match rule 3 or 4. An empty change list is `deep` (fail closed: a promotion push has an empty unpushed range).

## Acceptance criteria

1. `pushScan` unset or `"auto"`: a push of only text/style/locale/docs/plain code changes runs the
   quick layers (semgrep on the changed files, gitleaks on the commits); it does not run osv,
   trivy, hadolint, gosec or the project's `testCmd`. It prints one line: `auto push scan: quick (...)`.
2. `auto` with any rule 1-4 hit runs every layer, as `deep` does today, and prints
   `auto push scan: deep (<reasons>)`.
3. `deep`, `quick` and `off` in `host.json` behave as before. `NEO_PUSH_SCAN=deep` runs every layer
   whatever the host says; no variable lowers the level. A bad value still means `deep`.
4. If `scope.ts` fails to run or prints neither `deep` nor `quick`, `scan.sh` runs `deep`
   (fail closed to more scanning) and says so.
5. A NEW high or critical finding still blocks in `quick` and `deep` (exit 1); the baseline,
   write-time, pre-commit, nightly and `/security-scan` layers do not change. `/security-scan`
   stays always-deep.
6. `classifyScope` unit tests: one case per rule, one for each exclusion (a locale `auth.json`, an
   `author` path, a `.md` with `eval(`), the empty list, and that reasons never hold file content.
7. `scan.sh scope <repo> [range]` prints `deep` or `quick` (+ reasons) and runs no scanner; exit 0.
   `SECURITY_PARAGRAPH` in `standing-rules.ts` says: run `scan.sh scope`; `/security-scan` only when
   `deep` (auth, payment, upload, secrets, input handling stays `/security-review`).
8. Docs: `docs/security-checks.md`, ADR-0024 amendment, CONTEXT.md term; the worker rule says
   `/security-scan` is for auth, payment, upload, secrets or input-handling work (unchanged wording
   in `standing-rules.ts`, which already says this).

## Edge cases

- A repo whose first push has no remote: the range `HEAD --not --remotes` is all commits; the
  classifier reads them all (more likely `deep`, which is the safe side).
- Paths with spaces or newlines: NUL-separated input.
- Huge diffs: the diff file is read once, line by line, no shell interpolation of its content.
- The installed kit at `~/.claude/security` is a copy; the change is live only after the operator
  re-runs `bun tools/security/install.ts` (it keeps `host.json`). Not done here (ADR-0054: built on
  dev, not live). waselni shares this kit; its own order covers its repo-side files.

## Files

- `tools/security/scope.ts` + `tests/security-scope.test.ts` (new)
- `tools/security/scan.sh` + `tests/security-scan.test.ts` (push level only)
- `src/engine/standing-rules.ts` + its test (worker rule)
- `docs/security-checks.md`, `docs/adr/0024-...md`, `CONTEXT.md` (lead)

## Steps

- [x] 1. `scope.ts` + `tests/security-scope.test.ts` (implementer A)
- [x] 2. `scan.sh` auto level + `scope` mode + new tests (existing tests unchanged) (implementer B)
- [x] 3. `standing-rules.ts` SECURITY_PARAGRAPH + test (implementer C)
- [x] 4. Docs: security-checks.md, ADR-0024 amendment, CONTEXT.md term (lead)
- [x] 5. Verify (tsc, near tests), planner review, commit
