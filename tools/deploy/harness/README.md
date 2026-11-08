# Local deploy harness (opt-in)

W5 T31, spec section 14 H (AC H.1), ADR-0095. It proves the whole deploy path on this machine with no real server:
the engine's deploy runner and stepper, the real `sshTransport`, the real compiled shim (`tools/deploy/shim`, built by
`tools/deploy/build-shim.ts` into `dist/`), installed by the real `tools/deploy/install-host.sh` behind a forced-command
sshd.

## What runs

- `registry` : `registry:2`, pinned by digest, published on `127.0.0.1` only. The test pushes config-only images to it
  over HTTP, and the engine's `resolveImage` reads digest and revision label from it.
- `host` : Debian (pinned by digest) with sshd, a fake `docker` (`bin/fake-docker.sh`), a backup command and stubs for
  `systemctl` and `loginctl`. sshd is published on `127.0.0.1` only. The shim is copied in and installed at test time.
- Keys, the known-hosts file and the host config live in a temp folder. Nothing touches `~/.ssh`. The installer runs
  only inside the container.

## Run it

```
NEO_DEPLOY_HARNESS=1 bun test tests/deploy-harness.e2e.test.ts --timeout 300000
```

Without `NEO_DEPLOY_HARNESS=1` the test file skips and `bun test` stays fast. It needs Docker and, on the first run,
network access to pull the two pinned images and the Debian packages (`openssh-server`, `jq`, `procps`).

## What it checks

1. propose, approve, deploy, two health windows, `live`
2. a severe breach: `rolled_back`, the previous images run again
3. a breach over a forward-only migration: `needs_operator`, no rollback, one migrate
4. the engine dropped during `migrate`: a new engine reconciles, one migrate in the fake docker log
5. `ssh -tt ... bash` gets only the shim's `bad_request` answer
6. an `ssh -L` port forward is refused by sshd

## Clean up

The test calls `stopHarness` in `afterAll` (and on a failed start): `docker compose down -v --rmi local`, the host image,
the temp folder. If a run is killed, remove leftovers with `docker ps -a --filter name=neo-harness-` and
`docker compose -p <name> down -v`.
