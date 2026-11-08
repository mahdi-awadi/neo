# Change-sets and the project catalogue (W6, ADR-0103)

Built on `dev`, not live. Restart-gated. Everything is off by default: set `catalog.enabled` and `changesets.enabled`
(`docs/CONFIG.md`). Spec: `docs/superpowers/specs/2026-11-08-wcca-w6-cross-project.md`.

## What a change-set is

A change-set is one change that crosses projects through an API. The chief of staff plans it with the `change_set` tool.
You approve it once, on one card. Then the engine orders the legs, starts each leg only when the legs before it are live,
and verifies each one.

- `additive`: nothing that works today stops working. One `provider` leg, then the consumers that want the new field.
- `breaking`: something consumers use changes or goes away. An `expand` leg (the provider serves the old and the new form),
  one `consumer` leg for each consumer, and a `contract` leg (the provider removes the old form).

Neo pushes, merges and deploys nothing for you. You make each step live. "Live" is known from a W5 deploy fact, a release
tag, the remote branch, or your own confirmation.

## The `neo.yaml` file

Put `neo.yaml` at the root of each project (`catalog.file`). It uses the Backstage format. The `Component` name must equal
the project's folder name. Example values only:

```yaml
apiVersion: backstage.io/v1alpha1
kind: Component
metadata:
  name: shop
spec:
  type: service            # service | website | library | app | other
  lifecycle: production    # experimental | production | deprecated
  owner: neo               # description only; it never decides who deploys
  providesApis: [shop-api]
  consumesApis: [authkit-api]
  dependsOn: [component:authkit]
---
apiVersion: backstage.io/v1alpha1
kind: API
metadata:
  name: shop-api
spec:
  type: openapi            # openapi | asyncapi | graphql | grpc
  lifecycle: production
  definition:
    $text: ./api/openapi.yaml   # committed, inside this repository
```

The first problem in a file refuses the whole version. The file never says where a project runs.

## Accept a catalogue version

Neo reads `neo.yaml` from the base branch at each repo scan. A new version waits for you. A card appears, and you can use
the commands:

- `/catalog`: the projects, with the accepted and the waiting version, and graph problems.
- `/catalog <project>`: its type, APIs, dependencies and blast radius.
- `/catalog accept <project> <hash12>` or `/catalog reject <project> <hash12>`: answer a waiting version. A stale hash is
  refused.
- `/blast <project>`: who depends on it, directly and through others.

## Contract checks

A contract check is an entry in `groups.contract` of the project's `.neo/checks.json`. It has a `side`: `provider` (does
the new contract keep the baseline working) or `consumer` (does this code work with a given contract). Only the exit code
counts. A tool that is missing (exit codes in `verify.contracts.unavailableExits`) is "unavailable", never a pass.

Placeholders are allowed in the `run` array of a sided entry: `{base}` and `{head}` (provider only), `{contract}`
(consumer only), `{sha}` and `{env}`. Example:

```json
{
  "groups": {
    "contract": [
      { "name": "openapi-compat", "side": "provider", "apis": ["shop-api"],
        "run": ["docker", "run", "--rm", "-v", ".:/w:ro", "-w", "/w", "<oasdiff image pinned by digest>",
                "breaking", "{base}", "{head}", "--fail-on", "ERR"] },
      { "name": "client-fits", "side": "consumer", "apis": ["authkit-api"],
        "run": ["bun", "run", "contract:check", "{contract}"] }
    ]
  }
}
```

Other tools that fit: `buf breaking` (gRPC), `graphql-inspector diff` (GraphQL), `asyncapi diff` (AsyncAPI), and
`pact-broker can-i-deploy` for a project with a broker. A consumer can generate its client from `{contract}` and
type-check it, or compare a vendored copy with `{contract}`. A changed contract check is a policy change: you accept it
like any other.

## What you do at each step

1. **Accept the catalogues** of the projects in the change.
2. **Approve the change-set card** ("Approve and start"). Neo plans again at the tap. If a catalogue changed since the card,
   the change-set is `superseded` and must be proposed again.
3. **Make each leg live** (merge and deploy as you do today, or tap the W5 deploy card). The next legs start when the
   legs before them are live in every target environment.
4. **Answer a decision** if a leg fails or Neo cannot see a fact.

## Decisions

| Decision | Options |
| --- | --- |
| A leg failed | Retry · Finish without it (an additive consumer) · Keep both forms (the contract leg) · Cancel the change-set · Decide later |
| Live fact needs you | It is live · Not yet |
| Contract leg coverage gaps | Confirm all listed · Keep both forms · Wait |

Skipping the contract leg keeps both forms. That is always safe.

## The compatibility matrix

A compatibility cell is one result of a consumer's checks, at one commit, against one contract, in one environment. Cells
are cached by their inputs, so one never runs twice.

- `/compat <api> [env]`: the matrix from cached cells.
- `/compat <api> [env] check`: runs the missing cells in the background, up to `verify.contracts.matrix.maxCellsPerRun`.
- The `compat-matrix` loop does this each day. See `docs/loops.md`.
- A deploy proposal gets a compatibility line when `verify.contracts.matrix.onProposal` is on.

## Commands

`/changeset` (list), `/changeset <id> [leg]` (plan and legs, or a leg's handoff), `/changeset cancel <id>`,
`/changeset retry <id> <leg>`, `/catalog`, `/blast`, `/compat`. All are admin only.

## Limits

All are in `docs/CONFIG.md`: `changesets.maxLegs` (12), `changesets.legBriefMaxChars`, `catalog.maxBytes`,
`catalog.maxApis`, `catalog.maxRefs`, `verify.contracts.maxFileBytes`. Two legs that change one repository or one real file
with no order between them are refused as an impossible split. A handoff file is written in `changesets.handoff.dir`,
kept out of git, and removed when the change-set ends. The engine reads and verifies; it never edits another project's
files itself.
