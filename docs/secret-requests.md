# Secret requests

A way for an agent to ask a human for a credential without the value entering
chat, a prompt, a log or model context.

Both the Slack and standalone flows collect credentials through a one-time
page and encrypt them in the [CHS vault](https://github.com/chester-hill-solutions/chester-hill-solutions/tree/main/packages/vault).
Slack uses the key through the Worker’s workspace broker. The standalone
tool provides a command runner with redacted output.

The standalone page handler lives in `@chester-hill-solutions/vault/request`.
It defines a write-only `setSecret` port and an optional audit callback, so
the same page can front another credential store.

## Workspace access from Slack

Start with an ordinary message such as “@opencode, can you look at December
outreach in the Outreach Team workspace and tell me how it’s going?” The
bot adds an eyes reaction to acknowledge receipt. The agent can match a
known workspace name or resolve a workspace link from Slack through a supported
provider. If the name is ambiguous, it asks for the workspace link. When the
connection needs access, Slack shows **Connect workspace** in the thread and
sends the requester a private link after they click. Enter the read-only
workspace API key on that page. The Slack bot can use the workspace link to
offer the form even if the agent misses the workspace tool. A retry can reuse
a link the same requester already shared in that thread and session.

The requester gets a private receipt in the Slack thread while the Worker
verifies the key against the configured workspace endpoint. The Settings vault
stores it encrypted as a `connection:<target>:apiKey` entry. The target binds
the configured HTTPS endpoint and authentication method. The vault is scoped
to the Slack team and user within the Aboiteau agent. That same user can reuse
the connection across threads by identifying the workspace again.

The active turn and request survive Durable Object eviction. Settings uses the
key to read the configured workspace endpoint and returns only the redacted
data. OpenCode receives the result in the original session and answers in the
same turn. A refused key prompts the requester to reconnect.

After a controller restart, use the original conversation to verify that the
turn continued. A private receipt confirms credential intake. The continuation
and final answer have their own turn state. On the December 10 assessed
revision, the restart fixture intermittently missed continuation after
successful verification.
[Restart evidence and acceptance](roadmap.md#slack-workspace-access).

To move a credential verified before cross-thread reuse was added, an operator
can call `POST /api/conversations/<key>/workspace-access/migrate` with the
admin API token. It moves the verified key into the same requester’s scoped
vault and returns only a receipt. It preserves any newer shared key.

Configure Slack events and interactivity on the Worker’s HTTPS origin. Set
`WORKSPACE_STATUS_ORIGIN` to that origin and set `VAULT_MASTER_KEY` as a Worker
secret with 64 hex characters. Register supported providers in
`WORKSPACE_STATUS_PROVIDERS`. The workspace link supplies the ID at request
time. Set `WORKSPACE_STATUS_CONNECTIONS` for optional named aliases.

```json
[
  {
    "id": "metrics",
    "label": "Metrics",
    "origin": "https://metrics.example.com",
    "workspacePath": "/workspaces/",
    "statusPath": "/api/workspaces/{workspace}/status",
    "auth": "bearer"
  }
]
```

Use an HTTPS endpoint that enforces read access and returns reporting-safe JSON.
The Worker performs a read-only GET on that configured URL. Set `auth` to `api-key` for the
`X-API-Key` header. The agent can list the workspace names and labels and
choose a registered workspace. The requester can renew a 10-minute link
while the turn is still waiting, up to 20 minutes after the access request.
CallCaster campaign status is one example of this workflow. Delegated
sign-in for services that require a user session is a follow-on.

## Enabling standalone secret requests

The tool is part of the OpenCode runtime and is off by default. On a machine
running the standalone host:

```sh
export SECRET_INTAKE=1
export VAULT_MASTER_KEY="$(openssl rand -hex 32)"
# Optional: a tunnel profile or binary other than the default.
# export OPENTUNNEL_BIN=/usr/local/bin/opentunnel
```

Install [OpenTunnel](https://opentunnel.xyz) so the page can be published:

```sh
brew install anomalyco/tap/opentunnel
opentunnel up
```

Without the CLI the tool refuses unless `SECRET_INTAKE_LOOPBACK=1` is set, which
serves a loopback-only URL for same-machine use.

| Variable | Purpose |
|---|---|
| `SECRET_INTAKE` | Must be `1`; the plugin is not loaded otherwise. |
| `VAULT_MASTER_KEY` | 64 hex characters. Required unless `VAULT_MASTER_KEY_FILE` is set. |
| `VAULT_MASTER_KEY_FILE` | Path to a file holding the master key. |
| `VAULT_STATE_DIR` | Defaults to `$XDG_STATE_HOME/aboiteau/vault`. |
| `VAULT_WORKSPACE_ID` | Vault workspace. Defaults to `local`. |
| `OPENTUNNEL_BIN` | Tunnel binary. Defaults to `opentunnel` on `PATH`. |
| `SECRET_INTAKE_LOOPBACK` | `1` permits a loopback URL when no tunnel is available. |
| `SECRET_INTAKE_TTL_SECONDS` | Link lifetime, 60–3600. Defaults to 600. |
| `SECRET_INTAKE_APP` | Name shown on the page. Defaults to `OpenCode`. |

The master key is the root of trust. Keep it in a secret manager and inject it;
`VAULT_MASTER_KEY_FILE` is for hosts that cannot inject an environment variable.

## Flow

1. `request_secret` creates a pending request for one key.
2. The tool starts a loopback page, adds a random OpenTunnel route, and returns
   `{ requestID, url, expiresAt }`. The URL is a capability, not a secret; the
   agent shows it to the user.
3. The user opens the page and submits the value. The page writes it through
   `Vault.setSecret` and shows only a confirmation.
4. `secret_request_status` waits for the submission and returns
   `{ status: "received", key, receivedAt }`. The value is not in the response.
5. `run_with_secret` reads the stored values and runs one `/bin/sh -c` command
   with a minimal environment plus the requested variables. Occurrences of each
   value in stdout and stderr are replaced with `[secret:NAME]` before the agent
   sees them.

The tunnel route is removed and the local server stops shortly after the
request settles or expires. `request_secret` waits up to 20 seconds for the
public route to answer before returning, because a new route can reset while the
bridge applies it. The first tunnel on a machine can still take up to a minute
to issue its certificate.

## Hosted credential requests

The hosted product uses the same idea without a tunnel. The agent calls
`request_credential` to get a form spec, then asks its normal form tool. The
request names its target and can carry any text fields: an API key alone, a
username and password, an account ID and token, or another shape.

```json
{
  "target": "resend",
  "namespace": "provider",
  "fields": [
    { "key": "apiKey", "label": "Resend API key", "secret": true }
  ]
}
```

- Secret fields get the key `secret:<provider|connection|credential>:<target>:<field>`.
  The control plane writes those values to the Settings vault and replies to
  the form with `vault:<key>`; the agent never receives the value.
- Non-secret fields (a username, an account ID) pass through unchanged.
- Only namespaced vault keys are accepted. A form cannot overwrite an
  account-level record such as `github.token`.
- Work renders a secret field as a password input and shows the target, field
  labels and instructions. For generic credential forms, Slack points the
  user to Work. Supported Slack workspace connections use the private page above.
- The agent uses the receipt through the existing credential path or the
  scoped broker once that lands. The form flow itself only stores the
  credential; it does not grant a use.

## Using a stored credential

`use_credential` calls a provider API with a credential stored by the hosted
request. The agent supplies only the provider id and a path; the Settings
Durable Object reads the value, attaches the provider's auth header, calls the
provider's fixed host, and returns the response with the value redacted.

```json
{
  "provider": "resend",
  "method": "GET",
  "path": "/domains"
}
```

- Supported today: `resend` (`apiKey`), `cloudflare` (`apiToken`) and `github`
  (`token`). Google's OAuth2 exchange is not implemented yet.
- The provider catalog fixes the host and the auth style. A caller cannot
  choose another host, an absolute URL, a redirect, `Authorization` or
  `Cookie`; only `Accept` and `Content-Type` pass through.
- The host also fixes the operations: reads (`GET`) within the credential's own
  provider permissions, plus a short named list of writes. For Resend that is
  `POST /emails`, `/emails/batch` and `/emails/{id}/cancel`; for Cloudflare,
  writes under `/client/v4/zones/`; for GitHub, `POST`/`PUT`/`PATCH` under
  `/repos/` with no `DELETE`. Everything else is refused with `403` before the
  credential is read. `src/credential-operations.ts` is the table.
- Methods are `GET`, `POST`, `PUT`, `PATCH` and `DELETE`. Responses are capped
  at 64 KiB, requests at 256 KiB, and the outbound call at 15 seconds.
- The response body is redacted before the agent sees it. The credential is
  never logged, returned or placed in the container.
- Each attempt is audited with the provider, method, pathname, status and
  duration — never the value, query string, headers or body. The Settings
  object keeps the newest 200 records; a standalone host appends to
  `credential-audit.jsonl` (0600, rotated at 256 KiB) beside the local vault.

The broker core is host-neutral: it takes the provider catalog, an operation
policy, a `provider:<id>:<field>` read port and `fetch`. The Cloudflare adapter
is `src/settings-credentials.ts`; the standalone adapter is
`runtime/opencode/secret-request/broker.ts`, which reads the local vault. The
standalone tool is registered when the credential catalog is installed; the
local secret page still works without it.

The scope is per request, not per credential: the policy names methods and
path patterns, so a read-only use cannot become a delete and an email key
cannot become a key-management tool. It does not carve a single credential into
separate grants — rotating or narrowing that belongs to the provider's own
token permissions and to the operation table. OAuth2, renewal and the native
exposure/egress matrix remain open.

## Security properties

- The request id and form token are independent 256-bit values. The link is
  single-use, expires, and is burned after eight failed submissions.
- Pages send `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, a
  frame-denying CSP, no script, and no third-party resources.
- Submissions must be `application/x-www-form-urlencoded`; the handler refuses
  a browser request that reports `Sec-Fetch-Site: cross-site`.
- The intake has write-only vault access. It cannot read a value, and the
  receipt contains no value or fingerprint of one.
- The local vault file is `0600` in a `0700` directory, is written atomically,
  and refuses to parse as empty if it is corrupt.
  Reader-first writes preserve v2 for new and legacy secrets and retain v3
  on existing bound secrets. Stop all older writers before sharing the file.
  A competing writer fails closed. If a crash leaves `secrets.json.lock`,
  stop all local hosts and verify the recorded writer PID has exited before
  removing that lock. Keep `secrets.json` and the original master key.
- `run_with_secret` does not pass the host's credential environment; it builds
  `PATH`, `HOME`, `TMPDIR`, `LANG` and the requested secrets only.

## Limits

- This is a local-host capability. The hosted Worker has no local process to
  tunnel, and a hosted intake belongs on the authenticated Work route instead.
- The agent still chooses which secrets a command receives. The tool prevents
  the value from entering context; it does not decide whether the command is
  authorized to use it.
- A tunnel URL is a bearer capability while it is open. Anyone with the link can
  submit a value or cancel the request, but cannot read the stored secret.
- Output redaction is exact-value replacement. A command that transforms the
  secret (hashing, encoding, truncating) can still print a derived value.
- The command is its own process-group leader. The group is killed when the
  shell exits, so a background child cannot outlive the tool with the secret in
  its environment. Background processes are not supported.
- An abrupt host exit can leave a tunnel route pointing at a dead port until it
  is removed with `opentunnel route list` / `opentunnel route remove <name>`.

## Verification

- The vault package's `src/intake.test.ts` covers headers, one-time use,
  expiry, wrong-token burn, cross-site refusal, cancellation, write failure,
  size and concurrency bounds. Run it in the CHS monorepo with
  `bun test packages/vault/src`.
- `runtime/opencode/secret-request/*.test.ts` covers the local vault file,
  encrypted round trip and file modes, the request/status flow with a fake
  tunnel, route cleanup, and command injection plus redaction. Run it here with
  `bun run --cwd runtime/opencode test`.
