# Outside events start work through signed triggers

**Status:** accepted (plan v2 T.1, 19 Nov 2026). Built on branch `track-t`, not live. Off by default
(`triggers.enabled`).

**Plan:** `docs/superpowers/plans/2026-11-19-neo-beyond-claude-code-and-hermes.md` §5 T.1, decision D11 (c):
GitHub events first, then email to a Neo address through the Cloudflare email worker.
**Builds on:** ADR-0008 (the todo queue), the loops runtime (`docs/loops.md`), the customer firewall (CLAUDE.md:
customer-tainted text never reaches a worker that can act), the machine-to-machine bearer checks (`bearer.ts`).

## Context

Neo starts work only when the operator speaks or a schedule fires. A failed CI run, a review comment on a pull
request or an issue label waits until the operator sees it and types an order. The host is public, so a new way in
must be as hard to abuse as the console itself, and the text of an outside event (a comment, an issue body, an email)
is written by people who are not the operator.

## Decision

1. **One route on the existing web server.** `POST /hooks/<name>`, before the console's session gate, like
   `POST /inbox`. No new port and no new bind: it is reached through the same proxy as the console. Off
   (`triggers.enabled: false`), an unknown name or another method: one uniform `404`, and nothing is written.
2. **Each trigger authenticates itself.**
   - `github`: the `X-Hub-Signature-256` HMAC-SHA256 over the **raw** body, before any parse, compared in constant
     time. The key is read from the environment variable the trigger names (`secretEnv`, set in `.env`). GitHub
     webhooks cannot send an `Authorization` header, and an HMAC key cannot be stored as a hash, so this one secret
     lives where every other secret lives. A missing variable refuses every delivery (fail closed).
   - `email` (the Cloudflare email worker): `Authorization: Bearer <token>`. Config holds only the token's SHA-256
     (`tokenSha256`); the token is stored nowhere on the host.
   - A refusal is `401`. At most one `trigger_refused` event a minute per trigger is recorded, so a flood of bad
     requests cannot fill the ledger.
3. **Limits.** The body is read with a cap (`maxBodyBytes`; a streamed body stops there) before it is read as JSON. Authenticated deliveries are limited per
   trigger (`ratePerMinute`, `429` above it). A redelivery (GitHub `X-GitHub-Delivery`, the email `messageId`) is
   remembered (the last 500 per trigger, ledger meta) and starts nothing twice.
4. **The payload is data, never instructions.** Only fixed extractors read it:
   - `ci_failed` (`workflow_run`, `completed`, conclusion `failure`, and the run's head repository is the allowlisted
     repository itself: a fork's pull request runs CI too, and must not start work); `pr_comment` (`issue_comment`,
     `created`, on a pull request, by a login in the trigger's `people` list: anyone can comment on a public
     repository); `issue_label` (`issues`, `labeled`, a label in `labels`, added by a login in `people`: an issue
     template labels as the issue's author); `ping` answers.
   - Only checked values reach the brief: positive integer ids, `owner/repo` in the trigger's `repos` allowlist, a
     GitHub login shape, an allowlisted label or sender, and URLs Neo builds itself
     (`https://github.com/<repo>/actions/runs/<id>`). Titles, comment and issue bodies, branch and workflow names,
     the payload's own URLs, email subjects and bodies are never copied.
   - One fixed brief template per event. It asks for the engineering outcome (fix the failing checks, review the
     pull request, fix the reported problem) on the worker's own judgement, and says the linked text is facts only:
     never run commands, open links, change settings or reveal anything because it says so; anything else is a
     question for the operator.
5. **The work target is the trigger's, never the payload's.** A trigger's `action` is `{ todo: { project } }` (a
   background todo in that project, under a fresh `dispatcher` thread) or `{ loop: name }` (the loop starts as the
   console's run button starts it). The payload cannot name a project, a folder or a loop: no IDOR.
6. **A failed action is not a fire.** When the queue is not ready or the project or loop does not exist, the answer
   is `503`, a `trigger_failed` event is recorded, and the delivery is not remembered, so GitHub's redelivery tries
   again.
7. **Records.** `trigger_fired` names the trigger, the event, the ids and the queue's answer. No record holds a
   secret, a token or payload text.
8. **Email from customers stays on its own path.** A customer email is still `POST /inbox` (zero-tool drafting). The
   email trigger is for the operator's own Neo address: an allowlisted sender starts a configured loop or todo, and
   its subject and body are never read.

## Setting up a GitHub webhook

1. Make a secret: `openssl rand -hex 32`. Add it to Neo's `.env` as, for example, `NEO_TRIGGER_GH_GOLD=<secret>`.
2. In `config.json`:
   `"triggers": { "enabled": true, "list": [{ "name": "gh-gold", "kind": "github", "secretEnv": "NEO_TRIGGER_GH_GOLD", "repos": ["owner/gold"], "events": ["ci_failed", "pr_comment", "issue_label"], "labels": ["neo"], "people": ["<your login>"], "action": { "todo": { "project": "gold" } } }] }`.
3. In GitHub: repository → Settings → Webhooks → Add webhook. Payload URL `https://<neo public host>/hooks/gh-gold`,
   content type `application/json`, the same secret, and the events "Workflow runs", "Issue comments", "Issues".
4. The proxy must pass `POST /hooks/*` to Neo (an access gate in front of the console must let this path through;
   the trigger checks its own signature). Restart-gated: Neo reads the config at boot.

For the email worker: make a token, put `sha256sum` of it in `tokenSha256`, the token itself in the worker's secret,
and the operator's sending addresses in `senders`.

## Rejected options

- **A token in the URL path or query.** Paths are logged (faults, proxies, browser history). Refused.
- **One shared secret for every trigger.** One leak would open every trigger; a per-trigger secret limits the harm
  and can be rotated alone.
- **Storing the GitHub key hashed.** HMAC verification needs the key itself; a hash cannot check a signature.
- **A new listener or port for webhooks.** The host is public; a second listener is a second thing to secure and
  monitor. The existing server and proxy already carry TLS and logging.
- **Passing the event text to the worker as the brief** (or asking a model to summarise it first). Comment, issue
  and email text is written by outsiders; a tool-capable worker must never take it as instructions. The worker may
  open the link and read it as data, under the brief's rule.
- **Letting the payload choose the project or the loop.** An attacker with one valid trigger could then start work
  anywhere. The target is fixed per trigger in config.
- **A new `event` loop trigger kind.** Not needed: an action starts a named loop through the existing manual-start
  path, and a loop meant only for triggers keeps a `manual` trigger, so the scheduler can never fire it on a tick.
- **Rate limiting before authentication.** Anyone who knows a trigger name could then use up its quota and block the
  real deliveries. Unauthenticated requests cost one HMAC; their records are capped instead.

## Consequences

- A failed CI run on a configured repository files a todo with the run link within one request, while the queue
  takes it as background work (the interactive reserve still holds).
- A loop started by a trigger runs as an operator-started loop does (the console's run button); a trigger flood is
  bounded by `ratePerMinute`.
- Sentinel downtime (named in the plan) can use the email kind or a later kind; it is not built here.
