# ADR 0152 · Share context readings across the project list and dashboard

Accepted locally on 2026-12-20.

The project list and console could parse an entire conversation on the first request
after a restart. They also applied a model-wide context limit to sessions launched
with different limits. Use the same journal-first reader and session-specific SDK window
as the dispatch gates. Honor explicit overrides. Keep the transcript fallback for sessions
without a usable reading, and hide percentages based on a guessed window. Without
a measurement, omit the percentage and band. A measured zero still displays as 0%.

Use one observation of the worker to render each status icon and line. Recompute on
each request. This change leaves admission, billing, handoff thresholds and worker
execution unchanged.
