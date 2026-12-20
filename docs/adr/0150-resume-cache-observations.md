# ADR 0150 · Capture the transcript position before a resume

Accepted locally on 2026-12-20.

The cache lifetime estimator first uses the SDK's first call after a resume. To support
the fallback, the gate used to read and split the full transcript before each resume,
even when the SDK went on to supply the observation.

Capture the file identity, length and a short boundary fingerprint. Close the file.
If the SDK omits first-call usage and the session ID is unchanged, check the boundary
and read forward from that byte position, stopping at the first new assistant usage
with a valid nonnegative integer for cache reads. Only an explicit zero counts as a miss.
Skip a partial pre-resume line. A missing, rotated, truncated or visibly rewritten file
contributes no sample. The boundary check detects incidental changes to an append-only
file. It cannot authenticate the file or detect arbitrary changes elsewhere in it.

Context measurement, continuity requirements and model selection remain independent
of this optional observation. Numeric line readers remain available to offline callers.

Replay-Exempt: not-worker-behaviour: The context policy and worker input stay the same. Only observation of cache usage after a resume changes.
