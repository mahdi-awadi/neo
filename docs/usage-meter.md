# Usage meter, pace line and alerts (ADR-0113)

Built on `dev`, not live. Everything here is off by default. Specification: `docs/superpowers/specs/2026-11-12-p0-meter-and-pace-design.md`.

## What the meter books, and what it never reads

`tools/usage/meter.ts book` books the growth of the operator's direct Claude Code sessions (transcripts with entry point
`cli`) in the spend journal: one row per transcript and clock hour, source `direct`, key `direct:<session>` (a helper is
`direct:<session>/<agent>`). A second pass books nothing twice. It reads token counters, time, session id, folder name and
a helper's `agentType` only. It never reads message text, tool input or a helper's description. Neo's own figures
(`tokens`, cache shares, fresh starts, order and loop tokens) leave direct rows out.

It refuses a ledger below version 32 (exit 2). Run `bun --no-env-file tools/usage/meter.ts report --since <iso>
[--until <iso>] [--json]` to see totals per session, kind and model, and the findings. `report` writes nothing.

## The loop

`docs/loops/usage-meter.json` is the hourly script-only loop. Create it after the reload that brings ledger v32:
`bun --no-env-file tools/create-loop.ts docs/loops/usage-meter.json`. It starts disabled; enable it in the console.

## Knobs (all in `config.json`; see `docs/CONFIG.md`)

| Knob | Switches on |
|---|---|
| `usage.plan.read: true` | the plan reading (the real percent of each window) after a subscription result |
| `usage.alerts.enabled: true` | four alert kinds as attention items and one alert line each: projected week, model week, fork context, session burn |
| `spend.paceGuard: "observe"` then `"enforce"` | the weekly pace rule: observe records would-be holds; enforce holds background work over pace. Interactive work is never held |
| `usage.directGuard.enabled: true` | the optional hook below acts (read on each call) |
| `usage.pace.windows`, `usage.alerts.*Share` | which windows and thresholds the line and alerts use |

The pace line (`week 58% used (2.4 days left) · +18% in 24 h · 101% at reset if the last 24 h repeat`) shows in `/usage`,
the console usage card and footer, and the daily digest, only when a share is known.
A model-scoped window (for example Fable) holds only background work that runs on that model, and never other work.

## The direct guard hook (optional, the operator's own file)

Neo never installs this. It is the operator's own file: add it to `~/.claude/settings.json` when you want it
(`tools/usage/direct-guard.ts` always exits 0; with `usage.directGuard.enabled` false it prints nothing):

```json
{
  "hooks": {
    "PreToolUse": [
      { "matcher": "Agent", "hooks": [ { "type": "command", "command": "bun --no-env-file /home/neo/tools/usage/direct-guard.ts" } ] }
    ]
  }
}
```

Use the path of the Neo checkout. The hook skips Neo workers (`NEO_WORKER=1`) and any entry point other than `cli`. It
refuses a `fork` helper when the main thread's context is at or over `usage.directGuard.forkContextTokens`, and names
the cheap way. Probe P4 (`docs/sdk-notes.md`, "P0 probes") has not run: until it confirms the hook input and the deny
shape, treat the hook as untested.

## Optional status line writer

Probe P5 (`docs/sdk-notes.md`) found that the status line input carries `rate_limits.five_hour` and
`rate_limits.seven_day` (`used_percentage` 0 to 100, `resets_at` in epoch seconds), for subscribers after the first
response. The reader (plan T13) is built and off by default. Neo installs nothing in `~/.claude` (decision D1). To
use it:

1. Add the example writer as your status line in `~/.claude/settings.json` (your file; Neo does not change it):

   ```json
   "statusLine": { "type": "command", "command": "bun --no-env-file /home/neo/tools/usage/statusline-writer.ts /root/.claude/neo-rate-limits.json" }
   ```

   The writer keeps only `rate_limits`, writes the file with mode 600, and prints `5h 24% · 7d 41%`. It replaces an
   existing status line; merge it by hand if you have one.
2. Set `usage.statusLine.path` in Neo's `config.json` to the same file.

Each `book` pass then records the two windows as `rate_limit_sample` events (`via: "statusline"`) when the file is
newer than the last one read. The file only changes while a direct session runs, so the plan reading through the SDK
stays the main source; the pace guard treats an old sample as unknown (`usage.pace.maxSampleAgeMs`).

## The fan-out card

`docs/tools/fanout.md` is a `candidate` card (one brief file, fresh helpers, never a fork). To promote it, change its
`status` to `active` and run `bun tools/catalogue/install.ts` (it writes `~/.claude/skills/neo-tool-fanout/`).
Measure the gain with `meter.ts report` after use.
