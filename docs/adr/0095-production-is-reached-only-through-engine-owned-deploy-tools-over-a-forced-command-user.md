# Production is reached only through engine-owned deploy tools over a forced-command user

**Status:** accepted (2026-11-08: the operator approved the W5 spec and plan; decision 6 as the world-class plan
recommends, and decision 7's rule set (Decision 9) as written here). Built on dev, not live (commits bd4576b to ca05ae7;
todo #1181). Going live is the operator's reload (ADR-0054); every rollout step of spec 16 needs its own fresh approval
(ADR-0081). **Supersedes** ADR-0076 (one-use Codex production-launch grants, never built)
and, **for deploys**, ADR-0070 (the prod-ops SSH identity exception).
Spec: `docs/superpowers/specs/2026-11-06-wcca-w5-hosts.md` · Plan: `docs/superpowers/plans/2026-11-06-wcca-w5.md`.
Related: ADR-0006, ADR-0011, ADR-0024/0030/0039, ADR-0062, ADR-0069/0080/0081, ADR-0084 (workers run as the engine's
user), ADR-0087 (production telemetry, proposed), ADR-0096 (the deploy state machine).

## Context

Production is reached today by prod-ops sessions that `ssh` with a general key (a `deploy` user with sudo) under the
ADR-0070 exception, and by each project's own pipeline. Trusted folders approve risky shell calls by themselves: the
dropped reach plan counted at least 549 auto-approved `ssh` calls from prod-ops (2026-10-27). Workers run as the
engine's own user (ADR-0084 D3), so every fence on a key or a path is tool-level. Codex has no per-tool hook. The
world-class plan's constraint: production is reached only through engine-owned tools backed by credentials the engine
holds. Decision 6 chose the shape: a forced-command user per host, the key with the engine, no worker on any host.

## Decision

1. **One registry.** The engine's own config lists hosts (environment, address, key path, pinned host key, aliases,
   Docker and Kubernetes contexts) and, per project, its environments (host, owner, branch, domains, version and health
   URLs, image tag rule). Where production is and who deploys it come only from the engine's config, never from a
   project's files. W6.1 adds the descriptive catalogue (`neo.yaml`) to the same module, never these fields.
2. **No worker on any host.** Workers run only on the engine's host. A remote host runs only the deploy shim, one call at
   a time. Neo puts no runner, agent or MCP server on it.
3. **A forced-command user per remote host.** `neo-deploy`, with one root-owned `authorized_keys` line
   `restrict,from="<dev host addresses>",command="<shim>"`, and an sshd `Match User` block with `ForceCommand` and no
   forwarding, TTY or tunnel. The operator installs it with a script, as root, on the host.
4. **The shim.** One program compiled from Neo's repository (Bun), installed by checksum. A request is one base64url
   JSON token checked by the schema module the engine uses, never shell words. Nine verbs: `version`, `status`, `health`,
   `logs`, `pull`, `backup`, `migrate`, `up`, `job`. The root-owned host config says how (driver, folders, commands,
   health, metrics); the engine says what (project, services, image digests). Long steps are host jobs keyed by an op
   id: never run twice, never stopped by a dropped connection, never killed by the engine (a migration is never
   interrupted). Every call goes into the host's ops log. Drivers: Docker Compose with a pin file; Coolify's local API.
5. **Keys.** One ed25519 key per remote host in the engine user's `.ssh` folder (a path the secret guard protects), 0600.
   Config holds the path, never the key. Host keys are pinned. `ssh` runs with no user config, no agent, no forwarding,
   `BatchMode`, through `runCommand` with an explicit timeout. No key path, host key or token reaches a worker env, a tool
   answer, an event or a card.
6. **The honest limit, and what bounds it.** A worker's own processes can read the deploy key (decision 2). So the key is
   bounded on the host: `from=` makes it useless off the dev host; the forced command allows only the nine verbs; the
   host config pins repositories, folders and commands; the ops log records every call, and an op the engine never made
   freezes deploys to that host until the operator acknowledges it; host drift shows any change Neo did not record. Floor
   rule `deploy-identity` keeps every worker tool away from the key and the identity. A separate worker user would make
   the key OS-protected: the upgrade path, not a gate.
7. **Engine-owned tools.** Workers (both SDKs; Codex through its MCP bridge) get `deploy_status`, `deploy_health`,
   `deploy_logs` and `deploy_propose` on operator paths only, never on loops, consult runs, ingress or customer chats. No
   tool executes a deploy (ADR-0096). Production log lines reach a worker only under decision 5's data policy.
8. **NEO_ENV.** Every worker env carries `NEO_ENV`, the local host's environment (`dev`, or `staging`). Floor rule
   `neo-env` denies changing it. It names where a session runs, never what it may reach.
9. **The prod rule set (decision 7), the first `policy_rules` content.** Built-in rows seeded at boot, the operator's
   rows, and two floor rules in code. No rule allows. Recommended: floors `deploy-identity` and `neo-env` → deny;
   `prod-endpoint` (a command naming a staging/production host, address, domain or URL, unless the program only prints
   text) → ask, a fence escalation; `prod-docker`, `prod-kube` (a remote daemon or a production context) → ask;
   `prod-docker-default`, `prod-kube-default` (switching the default context, exporting a remote `DOCKER_HOST`) → deny;
   `remote-change` (an `ssh` call to any host that changes something, a remote-destination copy, a hidden remote script)
   → ask; `remote-db` (a database client over `ssh`) → ask; `prod-browser` (browser navigation to a production URL) →
   ask. Folders in `policy.prodShellFolders` (recommended: prod-ops) get today's behaviour (`ask_trusted`) for
   `prod-endpoint`, `prod-docker`, `prod-kube`, `remote-db` only. Matching uses the shared shell reader; the strictest
   verdict wins, so a rule never loosens the fence, the publication rule or a lane rule. One observe week first.
10. **ADR-0070, for deploys.** Deploys go through the tools; `remote-change` fences every change over `ssh`, prod-ops
    included. The prod-ops identity stays only for non-deploy work until the operator removes its entry (`/audit` shows
    it).
11. **ADR-0076.** Codex reaches a server only through the same tools; no grant, broker, egress allowlist or credential
    reaches its sandbox for production work.
12. **Installing is a release.** The user, the key line and the shim are the operator's own action, with its own OK.
    Registering a host plus the operator's first `/hosts check` is consent to read-only status calls only.

## Rejected

- **A runner or agent on each host** (the pull model; the dropped reach plan's node agent): more to secure than a forced
  command, and decision 6 says no worker runs there.
- **Docker's TCP port or `DOCKER_HOST=ssh://` from the engine:** full control of the host's Docker daemon.
- **Worker-held keys, or the ADR-0070 identity for deploys:** a worker would hold a general shell on production.
- **ADR-0076's one-use Codex grants:** an egress boundary Codex cannot enforce, a broker, credential injection.
- **GitHub Environments reviewers as the gate:** a paid plan for private repositories; ADR-0079.
- **Short-lived SSH certificates now:** the upgrade path when hosts multiply; one key per host needs no new service.
- **A Bash shim** (fragile parsing), **a Go shim** (a second copy of the protocol), **a containerised shim** (a Docker
  socket mount is root-equivalent anyway; every update an image publication; a container start per verb).
- **Regular expressions over the command line:** they miss chained, quoted and nested forms.
- **`NEO_ENV` per folder:** no worker runs on a production host.
- **Rule files in a project's repository:** a worker could edit the rules that judge it.
- **Allow rules, scoped grants or offers in W5:** they widen autonomy; they stay in the old P4 backlog.

## Consequences

- A project's deploy path changes only when the operator moves its target to `owner: neo`; until then Neo observes.
- prod-ops keeps its read work over `ssh` at today's behaviour in a listed folder; every change over `ssh` needs the
  operator or the deploy tools.
- The operator installs the shim per host and keeps `from=` current; the runbook covers rotation, revocation and the
  emergency stop.
- Stated limits: a determined worker process can read the deploy key (bounded as in Decision 6); a host name built at
  run time (`ssh $(…)`) is not caught by the rules.

## Amendment (2026-11-19, plan v2 S.2, D6 a): prod rules that hold

`policy_rules` held no rows and `prodRules` is `off`, so trust passed risky prod shell calls with no human (plan v1
3.7: 7,106 auto-approved risky calls). The built-in `prod-endpoint` rule needs the host registry and `prodRules`
on, and it has no key rule. A new rule, `prod-reach`, closes that gap without switching the whole rule set on:

- **What.** A Bash call that names a host of `policy.prodReach.hosts` (read like `prod-endpoint`: text programs never
  count) or a key of `policy.prodReach.keys` (any token that resolves to the file, through links too).
- **Effect.** `ask`: a fenced escalation, so project trust never approves it. It applies whatever `prodRules` says,
  like the operator rows. On a loop the escalation is denied, as every loop escalation is.
- **Where not.** A session whose project folder is in `exemptFolders` (prod-ops, allowed by ADR-0070). The exemption
  judges the session's project folder, not the shell folder, so `cd /home/prod-ops && ssh …` from another project
  still asks.
- **Facts, not code.** The hosts and keys live in config. `sshIdentities: true` reads the ADR-0070
  `ssh-identities.json` (paths only): each identity's key is a prod key and its folder is exempt. The deploy key of a
  registry host stays with the `deploy-identity` floor (a deny everywhere); it is not a `prod-reach` key.
- **Default.** Everything empty: today's behaviour. The rule is inert until the operator sets the values.

Rejected: seeding `policy_rules` operator rows of kind `endpoint` (a row has no folder exemption and no key matcher; a
key in a row would be a host fact in the ledger); putting the prod key in `hosts.<name>.ssh.key` (the floor would then
deny it in prod-ops too); a keyword regex over the command (bypassable and noisy).

## Amendment (2026-11-19, plan v2 S.3, D6 c): a second opinion on an unknown-tool deny

On a loop every escalation is denied, so a harmless tool the governor does not know is refused as firmly as a
dangerous one. `unknownToolJudge` (off by default) adds a second opinion for exactly that case:

- Only an escalation whose reason is exactly `unknownToolReason(tool)` (the governor's one builder; a reason joined
  with another rule's is excluded), on a loop, on own work.
- A judge run (the `judge` profile, Sonnet by default, zero tools, no MCP server) sees the tool name and a capped
  input and answers ASK or DENY. The opinion type has no "allow": only `agree` (the deny stands) or `card`.
- `card` raises an approval card on the escalation desk (`patientApproval`: reminders, then a deny on timeout). Only
  the operator's tap can allow the call. An error, `maxPerRun` reached, or no card channel keeps the deny.
- Each opinion is an `unknown_tool_judge` event (with the operator's answer after a card): the agreement stats that
  show whether the judge lowers false denies without a false allow.

Rejected: the judge deciding alone (D6 keeps the deterministic rule in charge); judging every escalation (risky shell
and prod calls have deterministic rules of their own); background dispatches and replays (a background dispatch
already asks; a replay must grade the same way every time).
