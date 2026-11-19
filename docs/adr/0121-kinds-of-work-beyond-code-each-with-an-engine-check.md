# Kinds of work beyond code, each with an engine check

**Status:** accepted for build (plan v2 track K = plan v1 P5, decision D7 (a), 2026-11-19). Built on branch `track-k`.
Off by default (`kinds.enabled: false`): with it off, the offered kinds, their text and every order are as before.
Plans: `docs/superpowers/plans/2026-11-12-best-in-class-super-agent.md` §P5 and
`docs/superpowers/plans/2026-11-19-neo-beyond-claude-code-and-hermes.md` §5 K.
Related: ADR-0085 (verified done), ADR-0112 (worker skill sets), ADR-0115 (done contract, tester, acceptance commands),
ADR-0012 and ADR-0081 (governor and approval cards), ADR-0032 (the shared browser).

## Context

- `work_kind` names code kinds only (`feature` … `investigate`). Each maps to the evidence Neo needs (`verify-profile.ts`).
- The operator also orders research, documents, slides, sheets, data work and browser tasks. Today these run as
  `feature` or `investigate`: they end on the worker's word, or are checked by code checks that prove nothing about them.
- D7 (a): every kind gets a check the engine runs. A kind with no check is not offered.
- The host has no `soffice`. It has `pdftoppm` and `pdftotext`, and the local Docker image `gotenberg/gotenberg:8`,
  which contains LibreOffice. Measured on 2026-11-19: with the forced-recalculation profile, LibreOffice in that image
  turned a formula cell with a stale cached `5` into `#DIV/0!`; without the profile it kept the stale `5`.

## Decision

1. **The router** (`src/engine/work-kinds.ts`). Six kinds beyond code join the code kinds: `research`, `document`, `slides`,
   `sheet`, `data`, `browser`. `WORK_KINDS` stays the code list; `ALL_WORK_KINDS` is what a stored order may carry, so a
   stored kind beyond code never reads back as `feature`. With `kinds.enabled`:
   - `dispatch` and `todo add` offer the kinds beyond code and say what each check is. Off, the schema and text are today's.
   - A kind beyond code is refused (never downgraded) when the switch is off or the order is customer work, at the tool and
     again at launch.
   - The kind adds run settings on top of the path profile: its skills join a configured skill list (ADR-0112);
     `research` gets the lead model and effort, a token budget, WebFetch without a card, and web `searcher` helpers;
     `browser` gets the browser-task governor rule.
   - A beyond-code order is verified in `enforce`, also on a project whose verification is off: it never ends on the
     worker's word.
2. **Evidence per kind** (`verify-profile.ts`): `research` → `research`, `document`/`slides`/`sheet` → `render`,
   `data` → `rerun`, `browser` → `browse`. The kind's own files (Markdown, office files, numbers and charts) imply no
   code kind; any other file the order touches still adds that kind's evidence (a wrong kind only adds). The `required-tester` items
   of a kind beyond code are checked by its own check, not by the running-app tester. A missing producer is
   `blocked`, never a pass (`PRODUCER_ORDER` runs all four).
3. **Research** (`research-check.ts`, `link-check.ts`):
   - The report is a committed Markdown file named in `report` evidence.
   - Every claim (bullet, table row, paragraph) has a link, inline or through a `[n]: url` line. Every line of the
     Sources list has a link too, so it cannot hide a claim.
   - Each link is fetched once. The fetch is fenced: http/https on default ports only, and every resolved address must
     be public (checked again on each redirect). It has a timeout, a byte cap and a redirect cap, and sends no cookies,
     auth or env. A dead link fails. No network at all is `unavailable`.
   - The engine picks a sample of claims from the head sha. A judge on the `review` path, with a fresh context, an
     empty folder and no tools except its answer tool, compares each sampled claim with the fetched text.
     `not_supported` fails. `unclear`, no answer, or a sampled claim with no readable source never passes.
4. **Document, slides, sheet** (`render-check.ts`):
   - The file is named in `report` evidence. It must open and render to PDF in a headless LibreOffice. A host `soffice`
     is used first; else the configured local image runs with no network, memory and process caps, a read-only
     input, and a named container that is removed after each run. The image is never pulled. No renderer means
     `unavailable`.
   - Pages are rendered to PNG and the text is read. Placeholder text fails: lorem ipsum, upper-case TODO, TBD, FIXME
     or XXX, "click to add", template slots.
   - A sheet is loaded with every formula recalculated and every sheet exported. An error value fails.
   - With `required-tester` items, a fresh helper on the `tester` path reads the PNG pages against those items.
     Unknown never passes.
5. **Data** (`data-check.ts`):
   - The worker writes `data.json` in the evidence folder (`run`, `output`, `chart`).
   - The script runs twice in the clean checkout. Both runs must leave the numbers file equal to the committed one,
     and the chart must exist as a PNG or an SVG.
   - The engine runs a worker's command, so the acceptance-command rule applies: its program must be one of the
     accepted policy's programs, and the governor must allow it.
   - The script is code, so the project's checks also run.
6. **Browser** (`governor.ts` `browserTaskVerdict`, `browse` producer):
   - The browser kind may read, navigate and type in the Playwright and Chrome MCP tools.
   - These actions ask the operator on the existing approval card, fenced so trust never approves them: a click whose
     description names publish, pay, send or a similar action; a click with no description; Enter; submit; script; an
     upload; accepting a dialog; any new browser tool. Autonomous paths deny them.
   - The check needs a before capture and an after capture (PNG or JPEG) for each step listed in `browser.json`. They
     are stored as evidence.

## Consequences

- Off by default; nothing changes until `kinds.enabled` is set (restart-gated). Turning it on lets the chief of staff
  pick the kinds; it costs a judge or look run per research or tester-checked document order.
- `kinds` is not in the replay harness hash (`HARNESS_SECTIONS`). A golden entry is code work; the set holds no kind beyond code.
- Known limits:
  - The link check resolves a name and then fetches it. A DNS answer that changes between the two (rebinding) is not
    pinned.
  - The browser rule reads the worker's own description of a click. A wrong description is not caught; an empty
    description asks.
  - The data kind has no dedicated read-only database tool yet. Its brief tells the worker to read the database only.
  - The research brief asks for Markdown reports only.
- Rollback: `kinds.enabled: false`. A stored todo of a kind beyond code is then refused at launch, never run as code work.
- This ADR number can collide with a parallel track: renumber at merge if needed.
