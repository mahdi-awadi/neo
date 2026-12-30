# Pull-request evidence for portfolio delivery

One monitored workflow confirms the result of that workflow. Portfolio delivery adds three independent monitored reads for a same-repository PR when the operator can name all required GitHub Actions jobs in one workflow attempt. The monitor continues to use the protected operator manifest, connection store and read-only GitHub routes. The Workspace join uses the checkout stamp and the current accepted local verification policy hash.

## Configure the operator's policy

Use one non-correlating monitor group with the canonical project checkout, exact head revision and explicit environment. In that group, configure four `ci` pins with the same account label and separate connection names, credential references and current grant revisions. Use the existing protected operator host boundary and leave monitoring disabled until separately approved. Each pin is one fixed GET with a single read scope.

| Service | Target fields beyond `service` | Neo scope label |
| --- | --- | --- |
| `github` | `repository`, `pull`, `run` | `actions:read` |
| `githubPr` | `repository`, `pull`, `workflowId`, `run`, `attempt`, `policy`, `author` | `pull_requests:read` |
| `githubPrChecks` | Same as `githubPr` plus `contexts` | `actions:read` |
| `githubPrReviews` | Same as `githubPr` plus `reviewers` | `pull_requests:read` |

`policy` is the current accepted local verification policy digest. `workflowId` is the numeric GitHub workflow identifier, `run` is the run ID as a decimal string, `attempt` is the numeric attempt, and `author` is the numeric GitHub PR author ID. Enter the complete list of required exact job names in `contexts`. Each identity is a job name within that repository, workflow, run and attempt. Keep the list to 1–20 unique exact names, including the complete expanded name for required matrix jobs. The engine verifies the returned workflow ID and latest known attempt against the independent direct workflow read. That response must identify the same PR and head. A rerun requires new operator-reviewed attempt pins. A renamed or missing context leaves the evidence incomplete.

`reviewers` lists 1–20 unique numeric GitHub account IDs authorized by the operator to provide an independent review for the PR. One eligible, current approval satisfies this policy. A latest unresolved change request from an eligible reviewer prevents it. Review history is stored as a separate normalized receipt. A dismissal, crossed PR, different head or expired approval cannot clear it. The PR author is ineligible for independent review. This policy covers the declared Actions jobs and reviewer list. Merge queues, branch protection, code-owner rules, status contexts from other providers and additional workflows remain separate from this report.

## How a report becomes current

The workflow observation, current non-draft PR, attempt jobs and review records must have exact checkout, environment, repository, PR, head, policy, account and attempt bindings. The four observations must be less than one minute apart, within their configured monitor freshness period. Each declared context must occur exactly once and succeed. Pending or inconclusive jobs elsewhere in the attempt prevent completion. An unresolved same-head CI failure requires new check completion evidence after that failure. GitHub's page-size boundary and any pagination header cause the list read to fail closed. No pagination is followed. Each list must fit in fewer than 30 records, and the jobs response count must match the complete list. Each receipt must match its latest successful monitor checkpoint in the Workspace ledger.
A failed or in-progress refresh withholds the previous receipt until the monitor records recovery.
A stale report expires according to the monitor freshness setting.

The actions job endpoint verifies the requested attempt. The other endpoints independently supply the workflow ID, current PR and review timeline. Grant expiry, rotation and revocation hide prior receipts. Replacing the accepted policy also holds reads using the old policy. The delivery projection provides the next evidence check. GitHub mergeability, approval to publish and release authority stay in their existing workflows.

Sources include the [workflow jobs API](https://docs.github.com/en/rest/actions/workflow-jobs#list-jobs-for-a-workflow-run-attempt), [pull request API](https://docs.github.com/en/rest/pulls/pulls#get-a-pull-request), [review API](https://docs.github.com/en/rest/pulls/reviews#list-reviews-for-a-pull-request) and [REST pagination](https://docs.github.com/en/rest/using-the-rest-api/using-pagination-in-the-rest-api).

The synthetic test reaches delivery through the operator monitor, existing credential-isolated read client, disposable checkout and SQLite evidence store. It injects DNS and transport and uses no provider account.

```sh
bun --no-env-file test ./tests/service-pr-evidence.test.ts ./tests/delivery-status.test.ts
```
