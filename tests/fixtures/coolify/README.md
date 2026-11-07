# Coolify API fixture

`openapi.json` is Coolify's OpenAPI document at release tag `v4.3.14` (the version the production host runs, per the
operator's host notes), downloaded unchanged from
<https://raw.githubusercontent.com/coollabsio/coolify/v4.3.14/openapi.json>. The shim's Coolify driver
(`tools/deploy/shim/drivers/coolify.ts`) uses these operation ids: `update-env-by-application-uuid`,
`create-env-by-application-uuid`, `start-application-by-uuid`, `get-deployment-by-uuid`, `list-deployments-by-app-uuid`.
`tests/deploy-shim-coolify.test.ts` serves only operations this document defines.

The document does not list the deployment `status` values. The driver reads `queued` and `in_progress` as running,
`finished` as success, and `failed`, `cancelled-by-user`, `cancelled-by-system` as failure (Coolify's deployment queue
states); any other value keeps polling until the rollout timeout.
