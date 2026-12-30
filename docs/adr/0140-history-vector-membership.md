# ADR 0140 · History vector membership index

Accepted for local development on 2026-12-18.

## Problem

The history indexer checks which texts lack vectors and counts the remaining backlog. Both checks can block other work in the daemon. The primary tree of the SQLite WITHOUT ROWID vectors table carries the embedding bytes even when a query only needs to know whether a key exists.

## Decision

History schema v4 adds a covering index on `vectors(tag, text_hash)`. Both absence checks explicitly use it. Ranking, model separation, chunk deduplication and keyword-only filtering remain unchanged. The index adds storage and write work per vector. It avoids a second cache and cache invalidation logic.

## Verification and rollout

On a disposable copy, both checks together went from 14.099 and 7.608 seconds in two passes to 0.195 and 0.230 seconds. Both versions returned an empty backlog. The migration preserved vector bytes and source, point and chunk counts. These are local observations. They do not prove the cause of an earlier request timeout or predict end-to-end performance.

Before an authorized rollout, allow space for the existing migration mechanism's full `.bak-v3` copy, the new index and SQLite temporary files. Confirm the restore drill and directory access first. An existing backup with that name is preserved, so check its provenance before relying on it. Do not overwrite or migrate the active store by hand. Verify schema version, history pass duration, coverage and request latency after activation.

## Follow-up · 2026-12-19

A live console probe overlapped a changing history pass. All requests succeeded, but some took
over a second. The overlap cannot establish a cause. A test confirmed that immediately resolved
promises allowed consecutive indexer steps to run before a pending callback. Yield to the event
loop between steps using the existing slice mechanism. Keep the existing single-flight guard
and writer checks. Record elapsed milliseconds by fixed step name on existing pass events,
including the final backlog queries. This adds no event for every idle tick and no source content.
Individual synchronous SQLite statements can still delay requests. Compare the same endpoints
during future passes alongside these timings before changing the schema again.
