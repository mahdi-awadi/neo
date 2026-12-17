# Local schema and correction reviews

Use these commands only with operator-approved, non-customer inputs. Nothing runs on a timer by default. The tool never calls an AI provider or opens a remote URL. It cannot grant access to a project, invoke a worker, edit an evaluator or install a skill. Keep the input files private. Never supply credentials.

```bash
umask 077
learn() { bun --no-env-file tools/pilot/learn.ts "$@"; }
evidence="$HOME/neo-private-learning"
mkdir -m 700 "$evidence"
```

Use an owned directory outside the checkout. All input files in that directory must be private regular files with mode 0600. Dates below are placeholders for the actual UTC expiration of an approval, ending in Z. Do not commit these files.

## Check one property of an installed dependency

After obtaining approval to read a specific local dependency and its official schema, save its identifying facts in `$evidence/source.json`. For example, replace the placeholders and select the actual property of interest.

```json
{
  "approvalRef": "local-review-1",
  "validUntil": "<UTC expiry>",
  "project": "P01",
  "root": "/absolute/path/to/approved/package",
  "packageName": "@app/client",
  "manifest": "package.json",
  "url": "repo:/schema.json",
  "field": "timeout",
  "maxAgeMs": 86400000,
  "pin": { "version": "2.1.0", "sha256": "<approved SHA-256 of exact schema bytes>" }
}
```

The manifest must identify an installed package with an exact version. `repo:/` starts at the approved directory. The path must stay inside it without symlinks. A standard JSON Schema that omits package identity needs the independently checked version and SHA-256 pin. You may omit `pin` if the document already declares the matching `name` and `version`. Only a primitive JSON Schema type or a single object or array type at `properties[field].type` is supported. A conflict, unsupported union or unverifiable schema stays unknown.

```bash
learn schema "$evidence" "$evidence/source.json"
learn refresh "$evidence" "$evidence/source.json"
```

Use `schema` for normal checks. It reads the installed version first. Stable facts reuse the private cache. `refresh` explicitly checks a changed document even before expiry. If the installed version changes, verify any new pin independently. The output includes the read count and a concise context line. `sources.json` stores the project scope, local source name, version, retrieval and expiry times, SHA-256 and the narrow type. Free-form page instructions never reach the context line.

For recurring reviews, put up to 50 approved requests in a JSON array called `checks.json` and invoke the following once after a dependency update or during an authorized maintenance check.

```bash
learn sweep "$evidence" "$evidence/checks.json"
```

The result lists each input index and counts the reads, known, unknown and refused entries. A refused source cannot stop the remaining checks. An unavailable or expired source retains dated evidence without claiming a current answer. Recheck the approved source to clear a contradiction. A stable fact causes zero schema reads and zero model calls.

## Evaluate a repeated correction

Use a **new private directory per candidate**. Obtain separate approval for access to a consistent Neo ledger snapshot containing only authorized data. Place that snapshot at `$evidence/ledger.db` as a private file. Use a proper SQLite backup that includes committed WAL contents. Never point this command at the running daemon. The copy opens read-only at the current ledger version, without migration. Changes are confined to `lesson.json` and a transient writer lock.

Save the operator's independent classification and scope in `review.json`. The project and folder must exactly match the snapshot. The folder is compared as a string and never opened. `live.sha` and `live.cfgHash` identify the baseline harness, distinct from the project commits under test. Omit `previous` if no prior isolated lesson exists.

```json
{
  "approvalRef": "review-1",
  "validUntil": "<UTC expiry>",
  "project": "P01",
  "folder": "/absolute/project/folder/in/snapshot",
  "cohort": "golden-1",
  "live": { "sha": "<full engine revision>", "cfgHash": "<64 hexadecimal characters>" },
  "classified": [
    { "id": 7, "lesson": "reproduce-first" },
    { "id": 8, "lesson": "reproduce-first" }
  ],
  "previous": "check-callers"
}
```

The candidate can suggest only an existing project lesson and cite correction IDs. Save this separately as `suggestion.json`.

```json
{ "project": "P01", "lesson": "reproduce-first", "evidence": [7, 8] }
```

```bash
learn propose "$evidence" "$evidence/suggestion.json"
learn score "$evidence"
```

The existing learning gate looks for a fresh repeated correction group, with separate verified own-work orders and matching reviewer classifications. Default skill eligibility requires completed operator or company tasks with a verified ready order in the prior 24 hours and more than 40 recorded calls. Customer, replay and unknown history are excluded. The two reviewed lesson templates cover reproducing a bug first and checking callers of a changed interface.

The proposal prints the exact draft and its candidate harness digest. Scoring needs genuine receipts from independently authorized sealed golden runs of both the live and candidate harnesses. Those runs may consume quota and are **outside this command**. After the runs, replace the private snapshot with an authorized consistent update at the same path and run `score` again. The checks reject training overlap, unproven tests, stale or unpaired runs, missing tokens and failed checks. The trial must verify at least as often and consume fewer tokens per verified case. A missing result stays pending. Never fill in missing grades manually.

Review the draft, evidence and costs. Only a winning result and a separate explicit human approval of the exact score digest can change the isolated rule.

```bash
learn approve "$evidence" "<score digest>" "<reviewer code>"
learn rule "$evidence" P01
learn revert "$evidence" "<reviewer code>"
```

Use `learn reject "$evidence" "<reviewer code>"` before approval to decline a proposal. `rule` gives the approved text for that project only, suitable for an isolated trial brief. It re-evaluates the private snapshot each time. A changed evaluation or review, expired approval, missing evidence or manual revert restores the earlier isolated lesson. The maximum probation period is the existing 14-day default. Nothing is copied to a live project or to a global skill directory.

The CLI returns 1 for unknown schema readings, missing or losing scores, expired trials or invalidated evidence. Refused input returns 2. Keep a single writer per directory. Preserve all records when investigating failures.
