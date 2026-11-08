# Deploy runbook (ADR-0095, ADR-0096)

Neo can deploy to a server for you. It is **off by default** and **built on dev, not live**. This guide is for the
operator. The design is in `docs/superpowers/specs/2026-11-06-wcca-w5-hosts.md`. The config keys are in
`docs/CONFIG.md` ("Hosts, environments, deploy, policy and `neoEnv`"). The terms are in `CONTEXT.md` ("Hosts and
deploys").

## What you approve

Only you start a deploy. A worker, a command or a typed reply never does. A worker can only **propose** (tool
`deploy_propose`). The proposal becomes a **deploy card**. The card shows exactly what will happen: the target, the
commit, the checks, the image digests, the migrations, the backup, the health windows and any rollback. Your tap on
**Approve** (Telegram or console) releases it. The tap is tied to the card's hash. If the card changes, an old tap does
nothing.

An approval covers the whole action the card describes, and nothing else. Pushing, merging, CI and publishing stay
separate actions with their own approval (ADR-0081).

## Words you need

- **Registry**: Neo's one list of projects, environments and hosts. It comes from `config.json`. Neo never reads it
  from a project's files.
- **Host**: a server Neo knows by name. The local host is where Neo runs. A remote host is reached only through its
  deploy shim.
- **Environment**: `dev`, `staging` or `prod`. **Owner**: `external` (the project's own pipeline; Neo only watches)
  or `neo` (changed only by Neo deploys). Every target starts as `external`.
- **Shim**: the one program the deploy key can run on a remote host. It takes only nine typed verbs.

## 1. Describe the hosts and environments

Edit `config.json` (it is machine-local and not tracked). Use `docs/CONFIG.md` for every key. A short example (the
names and addresses here are examples only):

```json
{
  "hosts": {
    "dev-local": { "env": "dev", "local": true },
    "prod-1": { "env": "prod", "ssh": { "address": "203.0.113.10", "key": "/home/neo/.ssh/neo-deploy-prod-1", "hostKey": "ssh-ed25519 AAAA…" } }
  },
  "projects": {
    "shop": { "environments": { "prod": { "host": "prod-1", "owner": "external", "domains": ["shop.example.com"], "healthUrl": "https://shop.example.com/health" } } }
  }
}
```

If one entry is wrong, Neo drops only that entry, writes one log line, and raises one `registry_problem` item. It keeps
the rest. Restart Neo to read the config again (reload is the operator's step).

## 2. Install the shim on a remote host

Installing the shim on a host is a release. You decide, and you give a fresh OK for each host.

1. Build the shim on the dev host: `bun tools/deploy/build-shim.ts`. Note the checksum it prints.
2. Make the key for the host: `bun tools/deploy/keygen.ts prod-1`. It writes `~/.ssh/neo-deploy-prod-1` (mode 0600),
   prints only the public line, and refuses to overwrite an existing key.
3. Write the host config for the shim. Start from `tools/deploy/host-config.example.json`. It says how each project runs
   on that host (driver, folders, commands, health). The engine says *what* to run; the host config says *how*.
4. Copy the shim, the public key and the host config to the host.
5. **Dry run first.** On the host, as root:
   `install-host.sh --print --pubkey <file> --from <dev host ip,ip> --shim <file> --sha256 <hex> --config <file>`.
   `--print` writes nothing. It checks the inputs and prints every file and step. Read the output.
6. Run the same command without `--print`. It is safe to run again. It makes the `neo-deploy` user, installs the shim,
   writes the root-owned host config, sets one `authorized_keys` line
   (`restrict,from="…",command="…" ssh-ed25519 …`) and adds an sshd rule. It checks `sshd -t` before it reloads sshd.
   It refuses a key that is not ed25519, an empty `from`, a wrong checksum and a host config that fails
   `shim --check-config`.
7. The script prints the host key line. Copy it into `hosts.<name>.ssh.hostKey` in Neo's config.
8. Reload Neo (your step), then send `/hosts check prod-1`. This is the first contact.

## 3. Keys

- One ed25519 key for each remote host. Config holds the **path**, never the key.
- The key works only from the dev host (`from=`) and only for the shim. It never goes to a worker. Workers cannot name
  it (floor rule `deploy-identity`).
- Honest limit: workers run as the same user as the engine, so a script a worker writes could read the key file. The
  bounds are in spec 5.9: `from=`, `restrict`, the nine verbs, the root-owned host config, and the ops log.
- **Rotate a key:** (1) make a new key with `keygen.ts` under a new host name or a new path; (2) on the host, as root,
  add a second `authorized_keys` line for the new key; (3) point `hosts.<name>.ssh.key` at the new key and reload;
  (4) run `/hosts check <name>`; (5) remove the old line on the host and delete the old key file.
- **Revoke a key:** remove its line from `~neo-deploy/.ssh/authorized_keys` on the host. This is the fastest stop. No
  Neo restart is needed.
- Run `/audit` any time. It checks key mode, owner, path, host key pins and more, and it never prints a secret.

## 4. The deploy card flow

1. A worker calls `deploy_propose`, or you send `/deploy propose <project> <env> [sha|ready] [svc,svc]`.
2. Neo checks the proposal. It refuses with one plain reason when something is wrong: no registry target, the owner is
   `external`, the host is frozen or mismatched, the branch is not the allowed one, an image has no matching commit
   label, and so on. Neo reads the image identity from the registry before it makes the card.
3. If no passing check exists at that exact commit, Neo runs a **revision check** first (state `checking`).
4. The card is posted. A newer proposal for the same target replaces an older open one.
5. You tap **Approve**. The deploy must start within `deploy.startWithinMs`, or it expires.
6. Steps run in order, each written down before it runs: preflight, pull, backup (with migrations), migrate (with
   migrations), up. Long steps run as detached **host jobs**. A dropped connection or a Neo restart never runs a step
   twice, and a migration is never interrupted.
7. Two **health windows** follow the switch. Both good: the deploy is `live`. A severe problem acts at once. A soft
   problem (error rate) acts only when both windows show it.
8. The card is edited at each step and shows the end state. A final card has no buttons.

Use `/deploy` for what is active and what is live. Use `/deploy <project> [env]` for one project.

## 5. Rollback

- **Automatic rollback** happens only when the database changes allow it (compatibility `none` or `backward`) and the
  deploy freeze is off. Neo puts the previous images back and watches one more window.
- With a forward-only or unknown migration Neo **never** rolls back by itself. The deploy goes to `needs_operator`. The
  card offers: **Roll back app** (two taps; the old images run over the migrated database; recorded as break-glass),
  **Keep**, and **Handled by me**. Neo never restores a database. The card shows the restore point of the backup.
- For a rollback you start yourself, use `/deploy rollback <project> <env>`. It makes a new proposal and a new card.
- Break-glass skips only a fixed few checks (missing evidence, the branch rule, the host-drift refusal, the
  forward-only rule for a manual rollback). It never skips image identity, the backup, release concurrency, the
  start-by time, or the two-step approval. It needs a reason of at least `deploy.breakGlassMinReason` characters.

## 6. Freeze

- `/deploy stop` freezes all deploys: no new proposal and no new step. Host jobs that run now finish. Health sampling
  continues. The freeze survives a restart.
- `/deploy resume` lifts it.
- The fastest stop on one host is to remove the `authorized_keys` line on that host (see Revoke above).
- A host with an **unknown host op** (a shim call in the host's ops log that Neo never made) is frozen by itself until
  you run `/hosts ack <name>`.

## 7. Commands (admin only)

| Command | What it does |
|---|---|
| `/deploy` | Active and open deploys, and every target's live version. |
| `/deploy <project> [env]` | Targets, live versions, host state and the last 10 deploys of one project. |
| `/deploy propose …` | Your own proposal. It still gets a card and needs your tap. |
| `/deploy rollback <project> <env>` | A rollback proposal. |
| `/deploy cancel <id>` | Cancel a `checking`, `proposed` or `approved` deploy. |
| `/deploy stop` / `/deploy resume` | The deploy freeze. |
| `/hosts` | Every host: environment, reachable, shim version, disk, frozen. |
| `/hosts check <name>` | The first contact, or a manual read. |
| `/hosts ack <name>` | Acknowledge an unknown host op (unfreezes the host). |
| `/rules` | List the prod rules. `/rules set <key> <deny\|ask\|ask_trusted\|off>` changes a built-in or operator rule. `/rules add <deny\|ask> <endpoint\|program\|path\|tool> <name> [project]` adds one. `/rules rm <op-key>` removes one. |
| `/audit` | The secrets and deploy-access checks, on demand. |

The console has Environments and Hosts panels, the deploy cards, and Adopt and Acknowledge taps on the host items.

## 8. The prod rules and their modes

The rules make the governor **stricter** only. They deny or ask; they never allow. Two **floor rules** are code and
cannot be turned off: `deploy-identity` (a worker may not touch the deploy keys or `data/deploy/`) and `neo-env` (a
worker may not change `NEO_ENV`). The built-in rules ask or deny when a command, URL or browser tool reaches a staging
or prod endpoint named in the registry, or changes things over `ssh`.

`policy.prodRules` has three modes:

- `off` (default): the built-in rules do nothing.
- `observe`: a built-in hit is recorded as a `policy_match` event. The verdict does not change. Neo writes at most one
  event for a rule, a folder and a command per `policy.observeEventEveryMs`.
- `enforce`: the built-in rules apply.

Operator rules from `/rules add` always enforce, in every mode.

`policy.prodShellFolders` lists folders (for example the prod-ops project) whose read work over SSH keeps today's
behaviour (`ask_trusted`). A change over SSH and every deploy still need you or the deploy tools.

**Fail closed at boot.** Neo reads the rule rows when it starts. If an operator row is bad, Neo uses the built-in rules
for that row, writes one event, and raises one needs-you item. If nothing compiles in `enforce`, an **emergency policy**
denies all remote reach until a good recompile. A good recompile resolves the item.

## 9. NEO_ENV

With `neoEnv.enabled: true`, every worker launch gets `NEO_ENV=<the local environment>`: `dev`, or `staging` on a
staging engine host. It tells a session where it **runs**, not where it may reach. A `workerEnv.NEO_ENV` value in config
is ignored with one warning. Project code that reads it should treat an unset value as `dev` and an unknown value as a
start-up error.

## 10. When Neo and your own pipeline both exist

- A target with `owner: external` is only watched. Neo shows its live version and the commits not deployed.
- Move a target to `owner: neo` one at a time, and only when you decide. Moving it means you switch the old pipeline off
  first (its own change, its own approval). A good first target: one service with no migrations, whose images carry the
  `org.opencontainers.image.revision` label.
- **Compose hosts.** Neo deploys by digest. It writes a pin file and keeps
  `/var/lib/neo-deploy/pins/<project>/current.yml` pointing at it. If you run `docker compose` by hand on that host,
  add `-f /var/lib/neo-deploy/pins/<project>/current.yml` after your own `-f` files. If you do not, the images revert.
  Neo then reports **host drift** at the next check.
- **Coolify hosts.** The app's compose file must name its images through variables like `NEO_IMAGE_API`. The shim sets
  those variables to the image digests and starts the rollout. This is a one-time change in the project's deploy
  repository, and its push needs your fresh approval.

The Coolify driver reads these keys from the host config (the shim's file, not Neo's `config.json`):
`requestTimeoutMs` (default `10000`) is how long one call to the Coolify API may take, in milliseconds. `rolloutTimeoutMs`
(default `1800000`) is how long the shim waits for a rollout. `pollMs` (default `2000`) is the gap between status checks.
If Coolify is slow to answer, raise `requestTimeoutMs`.

## Shim release

`SHIM_RELEASE` is a constant in `src/engine/deploy-protocol.ts` (now `1.0.0`). `tools/deploy/build-shim.ts` stamps it into
the shim it builds, and the shim reports it. `deploy.minShimVersion` (see `docs/CONFIG.md`) starts at the same value, and
the engine refuses a host whose shim is older. When you change the shim, raise `SHIM_RELEASE`, build it again and install
it on each host.

## 11. Rollout order (spec 16)

Each step that touches a server needs your OK.

1. Reload with everything off. Nothing visible changes.
2. Add the registry (every target `external`), `neoEnv.enabled: true`, `policy.prodRules: "observe"`, and
   `policy.prodShellFolders`. Run `/audit`. For one week, read the `policy_match` events and fix names.
3. Install the shim on a host (section 2). Run `/hosts check <name>`.
4. Set `policy.prodRules: "enforce"` after the observe week.
5. Pick the first `owner: neo` target. Set `deploy.enabled: true`, reload, propose, read the card, tap.
6. Move each further target on its own decision.
7. When prod-ops no longer needs SSH for deploys, you decide when to remove its `ssh-identities.json` entry and the
   general prod key from this host. `/audit` shows both.

## 12. The local harness (opt-in)

`tools/deploy/harness/` proves the whole deploy path on this machine, with no real server: a registry, a container host
with a real forced-command sshd, the real compiled shim installed by the real script, and a fake docker. It needs Docker
and, on the first run, network access. It stays out of the normal test run:

```
NEO_DEPLOY_HARNESS=1 bun test tests/deploy-harness.e2e.test.ts --timeout 300000
```

See `tools/deploy/harness/README.md`.

## Attention items

Deploy items appear in the needs-you list or in housekeeping, with AR and EN explanations: `registry_problem`,
`host_unreachable`, `host_mismatch`, `host_unknown_op`, `host_drift`, `deploy_key_problem`, `shim_outdated`,
`host_disk_low`, `deploy_stuck`, `undeployed` and `version_unconfirmed`. **Adopt current** (on `host_drift`) accepts what
runs now as the live belief. **Acknowledge** (on `host_unknown_op`) unfreezes the host.
