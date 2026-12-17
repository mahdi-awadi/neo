# Isolated SDK worker replay

Run from the repository root on Linux with Bun, Go 1.26 and a local Docker engine. The validator is built outside the checkout. The SDK adapters run the normal order code with scripted Claude and Codex transports. No real account, repository or payment is needed.

```sh
work=$(mktemp -d)
(cd tools/scheduler-lab && go build -o "$work/neo-control" ./cmd/neo-control)
bun --no-env-file test ./tests/worker-protocol.test.ts
tools/worker-lab/check.sh "$work/neo-control"
```

The Go build may download a pinned dependency. Cache the pinned Bun image from `check.sh` on the local Docker engine beforehand. The replay refuses a custom Docker context, remote socket or implicit download. The harness bundles the runner locally and binds only the generated script and a temporary P01 fixture into each container. It requests a non-root user, no network, a read-only root, no added capabilities, no privilege escalation, a temporary filesystem and resource limits. Confirm cgroup enforcement independently on the target host.

Each SDK must return a valid completion and cancellation trace. The Go reader validates the same compact versioned protocol as TypeScript. A foreign project, API billing, write access or an old epoch must exit without emitting a trace. These are static test capabilities. Actual claim, replay and recovery checks run in the separate [scheduler lab](../scheduler-lab/README.md). There is no path from these scripts to a live dispatch or daemon cutover. Independent review of any future live isolation boundary is still needed.
