# Slack sign-in runbook

Status: **scaffold**. The OAuth start/callback routes exist and stay inert
(501) until the Slack app and the vault secret are configured. No Slack API
call happens in tests.

- Source: `src/auth-slack.ts`
- Tests: `test/auth-slack.test.ts`
- Routes: `GET /api/auth/slack` (or `/api/auth/slack/start`) and
  `GET /api/auth/slack/callback`

## Configuration

Names only - every value is set in the target deployment, never in this repo.

| Field | Where | Purpose |
|---|---|---|
| `SLACK_CLIENT_ID` | Worker variable | Slack app client id. Public; safe to show in a URL. |
| `SLACK_REDIRECT_URI` | Worker variable | The exact OAuth redirect URL registered with Slack: `<APP_ORIGIN>/api/auth/slack/callback`. HTTPS (plain HTTP is accepted only for a localhost development host). |
| `SLACK_REDIRECT_ALLOWLIST` | Worker variable, optional | Comma/space separated extra redirect URLs that may be requested with `?redirect_uri=`. When set it must include `SLACK_REDIRECT_URI`; when unset the exact URI is the whole allowlist. |
| `slack.client_secret` | Settings vault key | Slack app client secret. Never a Worker variable, never logged, never returned. |
| `BETTER_AUTH_SECRET` | Existing AUTH-1 secret | Signs the state nonce. Slack sign-in introduces no new secret source. |

The route is inert (501, `configured: false`) when `SLACK_CLIENT_ID`,
`SLACK_REDIRECT_URI` or the vault client secret is absent. It does not fall
back to a partially configured flow.

## Slack app setup

1. Create the Slack app and enable Sign in with Slack (OpenID Connect).
2. Scopes: `openid profile email`. These are the only scopes the flow asks
   for; there is no bot scope in sign-in.
3. Redirect URLs: add `SLACK_REDIRECT_URI` exactly (Slack matches it
   literally). Add any additional `SLACK_REDIRECT_ALLOWLIST` entries there
   too.
4. Put the client id in `SLACK_CLIENT_ID` and the client secret in the vault
   under `slack.client_secret` (through the Settings vault, the same
   `/secrets/put` surface as other credentials - never in `wrangler.jsonc`).

## Flow

1. **Start** mints a random 256-bit nonce, reserves it in the AUTH-1
   verification table (one-time), and signs
   `{nonce, expiresAt, redirectURI}` with HMAC-SHA256 keyed by
   `BETTER_AUTH_SECRET`. TTL: 10 minutes. The nonce is also set as an
   HttpOnly `aboiteau_slack_state` cookie scoped to `/api/auth/slack`, so a
   callback URL cannot be replayed into another browser (login CSRF). The
   browser is redirected to Slack with the signed state.
2. **Slack** authenticates the person and returns `code` and `state`.
3. **Callback** verifies the signature first, then the payload shape, then
   expiry, then the redirect allowlist, then the browser cookie, then
   consumes the nonce (first consumer wins, so a replay fails). Only after
   all of that is the code exchanged.
4. **Team gate**: the Slack team id must match exactly one row in
   `tenants.slack_team_id`. An unknown team is refused before any session
   exists.
5. **Session**: the Slack email is resolved to an AUTH-1 user (created when
   Slack reports the email verified), a Better Auth session is created, and
   the tenant binding is written to the tenant default agent's Settings
   object. The cookie is the AUTH-1 session cookie with its hardened
   attributes.

## Responses

| Situation | Status |
|---|---|
| Not configured (client id, redirect or vault secret absent) | 501 |
| Start accepted | 302 to Slack |
| Signed in and bound | 303 to `/` with the session cookie |
| Missing/malformed/forged/expired/replayed state | 400 |
| Redirect not allowlisted or not the state's redirect | 400 |
| Slack returned an error, or no code | 400 |
| Code exchange failed | 502 |
| Unknown Slack team | 403 |
| Existing local account with an unverified email | 403 |
| Tenancy or auth unavailable, session write failed | 503 |

A refusal never sets a cookie: the cookie is only produced after the team gate
and a successful exchange.

## Audit events

Structured one-line logs (JSON), never containing a state, code, token, email
or secret:

- `auth.slack.refused` with `reason` (`state_invalid`, `state_expired`,
  `state_replayed`, `redirect_not_allowed`, `exchange_failed`,
  `team_unknown`, `email_unverified`, `tenancy_unavailable`,
  `session_failed`, ...), `status` and, when known, `teamID`/`tenantID`.
- `auth.slack.signed_in` with `teamID` and `tenantID`.
- `auth.slack.binding_failed` when the session exists but the tenant binding
  could not be written (tenant routes then stay closed for it).

## Verification

```sh
bun run test:workers -- test/auth-slack.test.ts
bun run typecheck
# Start: with configuration present it must redirect to slack.com; without it, 501.
curl -sS -o /dev/null -w '%{http_code} %{redirect_url}\n' "$DEPLOYMENT_URL/api/auth/slack"
```

## Prerequisites outside this scaffold

- The `SLACK_CLIENT_ID`, `SLACK_REDIRECT_URI` and optional
  `SLACK_REDIRECT_ALLOWLIST` fields are not yet declared in `src/env.ts` or
  `wrangler.jsonc`; the route reads them as optional extension fields.
- `slack.client_secret` must be readable by name through the Settings DO
  (`READABLE_SECRET_KEYS` in `src/secret-read-policy.ts` currently allows
  only the GitHub token).
- There is no operator-facing route yet to write an arbitrary vault secret;
  provisioning the Slack client secret needs one.
