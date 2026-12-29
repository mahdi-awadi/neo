# ADR-0173 — Temporary mobile parse5 security override

**Status:** accepted; supported-runtime compatibility and committed dependency
rescan conditions are met.

## Context

The required deep scan after the Codex model/SDK update reported high dependency
findings in the tracked mobile lockfile. The lead verified fixed advisory ranges:
node-forge 1.5.0 or later, and parse5 8.1.1 or later. These findings remain real
security-gate work even though the model/SDK change did not introduce them.

Expo's existing node-forge range accepts a fixed release, so an ordinary lockfile
refresh suffices. The affected Jest environment's current jsdom dependency still
requests parse5 7.x, and the lead found no compatible parent release or 7.x
security backport. The required correction crosses that parent's declared major
version range and therefore needs an explicit compatibility decision.

## Decision

Use the existing npm override facility to pin parse5 8.1.1 in the affected mobile
test dependency graph, alongside an ordinary supported node-forge lock refresh.
Keep the change within `apps/mobile/package.json` and its npm lockfile. Preserve
test scripts, test expectations, scanner policy and unrelated package versions.

Before adopting the override, verify that the resolved jsdom can synchronously
load and use the fixed parser on the supported mobile test runtime. Exercise
the existing parser integration and run the relevant existing mobile checks.
A disposable checksum-verified Node 24 fixture may establish compatibility, but
does not replace those checks or justify silently changing the required runtime.
Verify the lockfile resolves fixed versions and that the dependency findings
disappear in the subsequent scan. If compatibility fails, do not apply the
override merely to satisfy the scanner; report the actual dependency constraint.

Remove the override when a supported jsdom/Jest parent release selects a fixed
parse5 version naturally. Recheck the same integration when removing it.

## Rejected alternatives and limits

- Wait on the vulnerable parent or accept fingerprints: leaves a new high finding
  unresolved and conflicts with the operator's security gate.
- Broadly upgrade Jest, Expo or the mobile framework: expands scope without a
  verified parent release that fixes this dependency.
- Edit dependencies in node_modules or scanner output: not reproducible from
  the committed manifest/lockfile and does not correct the source dependency.
- Treat a successful install as compatibility proof: the parent requested a
  different major, so actual jsdom/parser behavior must be checked.

The separate Trivy findings in untracked research files concern the installed
scanner's publication scope (ADR-0104). This dependency decision does not suppress
those reports, change shared checks, authorize publication or prove activation.


## Acceptance evidence (2026-12-29)

Commit `910cbcca` contains the mobile correction. Actual jsdom 26.1.0/Jest
integration checks passed on checksum-verified Node 24.24.0, within the unchanged
`>=24.3.0` requirement. Existing mobile device-screen checks (two), native checks
(three), and mobile typecheck passed without changing scripts or expectations.
The committed rescan `.security/reports/push-20261229-190123.json` confirms all
three targeted OSV dependency findings are gone and reports `incomplete: []`.

Acceptance of this dependency decision does not clear the remaining nine high
Trivy findings in untracked research files. Shared-kit installation/acceptance
decision `06d84fbe` and note #1551 remain open; the overall security gate remains
blocked pending that authorized process.
