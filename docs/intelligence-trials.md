# Engineering intelligence trials

Neo uses Codebase Memory for structural navigation, then checks current source. SQLite and Qdrant history, ADRs and project auto-memory continue to supply durable context. The developer trial is opt-in and runs offline. It has no daemon entry point, worker MCP server, automatic model calls, retain or reflect actions, or access to a connection grant.

## Queued tasks and interactive replies

Independent todos start with fresh sessions. If a project has unrelated work in flight, its todo waits for that worker to finish. A parked worker may close through Neo's normal idle-holder policy, and its own session remains available for an explicit interactive reply. Use the existing focused-session reply or project-message path to speak to an open worker. Same-task retries and recorded continuations can reuse proven context. Legacy queue records with missing ownership facts start fresh. Customer dispatch keeps its separate fenced path.

## Run the fixed comparison

```sh
bun --no-env-file tools/intelligence/compare.ts
bun --no-env-file test tests/intelligence-trial.test.ts
```

The comparison creates a disposable Neo-owned Git checkout and SQLite ledger. Serena's fixture contains a real TypeScript alias use and a same-name decoy. The baseline uses three simulated graph candidates and a manual reading of current source. The import and baseline both verify 2 of 2 expected locations. The import discards the decoy. For Hindsight, two fixed held-out queries compare hand-authored response rankings with the order of Neo's verified lesson receipts. Both retrieve the expected lesson first in 1 of 2 queries and within two hits in 2 of 2. This tests the import path and measures its local projection sizes and elapsed time. The comparison makes zero native Serena, Hindsight, Qdrant or coding-model calls. It does not measure native ranking quality, provider tokens, money or operator time.

## Import an operator capture

Start with a disposable development work root and the named project checkout within it. Use an explicit, consistent local copy of the Neo ledger with mode 0600. The CLI opens this snapshot read-only and requires the current schema. The project still needs its recorded Workspace roadmap. The Workspace scope stamp identifies the canonical checkout, so a newly copied checkout needs its own recorded scope. Use the actual project name, scope stamp, roadmap revision, eligible development task ID and full Git HEAD in a separate approved request file.

Both files are local JSON. The approved request contains the scope fields below and the tool-specific fields in the next two sections. Choose a new request ID for each distinct authorized query.

```json
{
  "environment": "dev",
  "project": "fixture",
  "taskId": "routing",
  "requestId": "trial-001",
  "stamp": "<64 hex characters>",
  "revision": 3,
  "head": "<full Git HEAD>"
}
```

The capture is an object containing `request` and `response`. Copy the exact approved request into `request`. Put the original provider response text in `response` using ordinary JSON string encoding. Serena has two separately captured response texts, so its `response` is an object with the string fields `definition` and `references`. Keep the tool's returned text intact, including a shortening prefix if present. The import accepts up to 64 KiB and produces only bounded structured output.

```sh
bun --no-env-file tools/intelligence/index.ts --enable import \
  "$WORK_ROOT" "$PROJECT_FOLDER" "$LEDGER_SNAPSHOT" "$APPROVED_REQUEST" "$CAPTURE"
```

Any separately authorized native call happens in the operator's existing tool setup against the approved development scope. Neo validates the capture and reports `imported` provenance. The synthetic comparison reports `fixture`. No broker-observed results are produced. Echoing a request alongside an imported payload pins the comparison to its intended scope and does not attest who ran the tool. A future broker trial would require an approved fixed-query adapter and verification of its grant revision. This importer does not change the broker's no-argument read interface.

### Serena symbol ambiguity

Add `"tool":"serena"`, `"path":"src/model.ts"`, `"symbol":"score"` and `"files":["src/model.ts","src/caller.ts"]` to the approved request. The trial supports a unique top-level TypeScript function in the definition file and at most eight explicitly listed source files.

On the authorized Serena LSP capture, call `find_symbol` with `name_path_pattern` set to the absolute name path `/score`, `relative_path` set to the approved definition file, and `depth:0`, `include_body:false`, `include_info:false`, `substring_matching:false`, `max_matches:1`. Then call `find_referencing_symbols` with `name_path:"score"` and the same `relative_path`. The importer accepts the flat definition result with `body_location` and grouped reference results with the marked matched line or numeric reference line. It abstains on count-only, unsupported or ambiguous results. Use the pinned output format and recheck it before trying a different Serena version. [Serena tools and API](https://oraios.github.io/serena/01-about/035_tools.html)

Neo reads only the approved tracked TypeScript files, up to 24 KiB each, through its existing descriptor-anchored file reader. Both current contents and the admitted HEAD must agree. Each accepted location has only a relative path, zero-based line and character range, and the source identifier. The compiler host sees only those snapshots, including for module resolution. A source change, symlink, secret or missing source causes abstention. A mismatched or ambiguous reference is counted and omitted.

### Hindsight verified lessons

Add `"tool":"hindsight"`, `"bank":"neo-dev-<first 16 characters of stamp>"` and a short approved query. To inspect the eligible local IDs and structured receipt facts, use the same approved request with the `lessons` command.

```sh
bun --no-env-file tools/intelligence/index.ts --enable lessons \
  "$WORK_ROOT" "$PROJECT_FOLDER" "$LEDGER_SNAPSHOT" "$APPROVED_REQUEST"
```

For a separately approved offline comparison, use a development bank containing only the exported verified lesson facts and their exact `document_id` values. Issue the pinned query against that bank using native Recall, with source facts, chunks and traces omitted. The importer reads the native response's ranked `results[].document_id` fields. It ignores result text and rejects IDs outside the current proof set. [Hindsight Recall API](https://hindsight.ai/oss/1.3/developer/api/recall)

Neo revalidates the matching portfolio todo, accepted policy, exact verification, acceptance contract and ancestry of the checked revision. Replay and customer orders cannot supply lessons. A changed proof yields a different ID or makes the lesson ineligible. Missing observations and rejected candidates stay visible in trial evaluation. Keep failed or empty queries in the same denominator when comparing with the existing search and review workflow. A stronger held-out comparison and separately authorized native execution are needed before considering default activation.
