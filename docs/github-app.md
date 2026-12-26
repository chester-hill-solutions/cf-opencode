# Connect GitHub to an agent

A workspace owner can manage two separate GitHub connections for one agent.
Each connection requires an active workspace owner session and live
revalidation of the agent selection and role.

| Connection | Consent | Stored as | Used for |
| --- | --- | --- | --- |
| Metadata-only | GitHub App installation or fine-grained token with Metadata: Read | `connection.github` in the isolated connection broker | Repository metadata checks only |
| Code and publish | Fine-grained token with Contents: Read and write for one repository; add Issues: Read and write or Pull requests: Read and write only when evidence comments are enabled | `github.token` in the agent's encrypted Settings vault plus code-connection metadata (including the off-by-default evidence opt-in) | Workspace checkout/fetch, branch sync, reviewed draft pull requests, GitHub Actions evidence and review automation; optional revision-bound PR evidence comments |

Metadata access never grants code or publish access. Workspace operations
read only the code/publish connection, and only when its recorded repository
matches the workspace's bound repository. Absence, replacement and
disconnection fail closed; there is no global fallback in strict tenancy.

## Discover access before asking for approval

In an opted-in Work conversation, the agent calls `github_repository_inspection`
with `{"action":"discover"}`. The signed session must still have inspection
permission for the selected agent. The host returns only the public GitHub
reference, provider, fixed operation, setup path, state and repository (or null).
It reads connection metadata without decrypting the credential, contacting
GitHub or creating an approval request.

| State | Next step |
| --- | --- |
| `missing` | The owner opens [Settings → GitHub](/settings/#github) for the intended agent and connects one repository for metadata access. |
| `expired` | The owner reconnects in Settings. Run discovery again after setup. |
| `approval_required` | Check that the returned repository matches the task. Request one inspection and wait for the owner’s decision in Settings. |

Keep credentials out of chat. Discovery reports local connection state, not
live provider health. A revoked provider grant can still fail at use. Use
`status` with the request ID to check an existing decision.

## Operator setup

Create a dedicated [GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app).
Choose the accounts that should be able to install it. Use the exact public
HTTPS Worker origin configured as `APP_ORIGIN`, without a trailing slash.
The callback URL is `<APP_ORIGIN>/api/agent/connections/github/callback`.

1. Enable expiring user tokens. Leave **Request user authorization (OAuth)
   during installation**, the device flow, setup URL and webhooks disabled.
   The installation and owner authorization are separate actions.
2. Grant only **Repository permissions → Metadata → Read-only**. Request no
   other repository, organization or account permissions. The connection
   rejects broader permissions, suspended installations and installation
   access to all repositories.
3. Configure these Worker bindings in the intended environment. Read the app
   values from the registration. Keep the OAuth client secret in the Worker
   secret store, out of files, screenshots, command arguments and logs.

| Binding | Value |
| --- | --- |
| `GITHUB_APP_ID` | The numeric App ID as a decimal string |
| `GITHUB_APP_SLUG` | Lowercase slug from the App's public GitHub URL |
| `GITHUB_APP_CLIENT_ID` | The GitHub App client ID |
| `GITHUB_APP_CLIENT_SECRET` | A client secret generated for this GitHub App |

The existing session, tenancy and encrypted vault configuration must work.
No App private key or installation token is needed. The legacy onboarding
OAuth bindings do not enable this flow. Incomplete registration hides the
GitHub App option. A fine-grained personal token remains a separate choice.

## Code and publish connection

This is a separate consent from metadata access. In Settings, choose the
agent and create a fine-grained GitHub token for exactly one repository with
**Repository permissions → Contents: Read and write**. Metadata read is
included automatically by GitHub. The owner pastes the token into the code
and publish section; the broker verifies the account, the exact repository and
write access, then stores the token encrypted in the agent's vault. The token
is never returned to the browser, assistant, workspace or logs.

Connect, replace, check, toggle evidence comments and disconnect all require the
workspace owner role (`github.read` for status and `github.manage` for
mutations), CSRF and a live session binding. Replacing or disconnecting affects
later clone/fetch, sync, publication, Actions and review operations for that
agent only; another agent's connection is untouched. Before every use the
Worker requires the connection's repository to match the workspace's bound
repository.

### Review evidence comments (optional)

Writing revision-bound review evidence to GitHub is a separate consent from
draft publication and is **off by default** for new and existing code and
publish connections. A workspace owner enables it with **Enable evidence
comments** in Settings → GitHub → Code and publish. Because GitHub applies
comment permission to the token, an enabled connection needs a fine-grained
token that also grants **Repository permissions → Issues: Read and write** or
**Pull requests: Read and write** for the same repository. Connection
verification still confirms repository access and Contents write only; GitHub
does not expose a harmless permission introspection endpoint, so Aboiteau
classifies a GitHub 401/403/404 during delivery as a permission failure with
that guidance. Rate limits are classified only for 429 or 403 responses with
`x-ratelimit-remaining: 0` or `retry-after`; other responses such as 503 with
`retry-after` remain unavailable and 401 remains a permission failure.

Comments are visible to everyone who can read the repository and remain on
GitHub until edited or deleted there; Aboiteau reset or local history limits do
not remove them. Replacing the token, disconnecting or opting out stops later
delivery calls; pending or failed evidence reports disabled and retries are
refused, while an already delivered historical summary still shows its existing
comment link without calling GitHub. Reconnecting resets the opt-in to off.
Old connection metadata without the field (including legacy
`{revision, connection}` records) is read as off. There is no automatic
backfill: after an owner enables comments for a previously disabled
publication, live status reports pending/retryable and Work offers **Retry
evidence**. Publication still succeeds when evidence is disabled, fails, is
rate limited or GitHub is unavailable. Only one marked comment per exact
base/commit/tree revision is created or updated. Command arguments are
redacted and bounded before posting: tokens and long opaque values, URL
credentials/query/fragment, `KEY=value` assignments, auth headers/schemes,
home, general POSIX/Windows and UNC paths (including spaced, quoted and paths
adjacent to flags, schemes and hosts) are removed. Validated structural fields
such as the base commit, head, tree, repository URL and refs remain exact in the
comment header. Retained v1 evidence records are redacted, bounded and migrated
when loaded, including delivered records on read/resume without extra GitHub
calls, so raw argv is not kept or written back to storage. The rendered comment drops whole
rows to stay within 12,000 characters, keeps markers/header/"Not verified"
footer, and falls back to a minimal bounded summary if metadata alone exceeds
the limit.

The pre-tenant onboarding OAuth/token routes write the global Settings DO and
are kept only for onboarding compatibility. Strict-tenancy Work conversations
never read that global credential.

## Owner setup

In Settings, choose the correct agent and GitHub repository. Open the
installation link in a separate tab. Choose **Only select repositories** and
include that repository. If an organization requires installation approval,
wait for an administrator to approve it. Return to Settings and authorize in
the same signed-in browser. Replacing an existing connection requires the
latest saved revision.

The [GitHub App authorization flow](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app)
uses state, S256 PKCE and the fixed callback. The pending request lasts five
minutes. Starting over supersedes it. After cancellation, expiry, sign-out,
a change of agent or an uncertain response, reload the saved connection and
start again if needed.

Aboiteau requests `offline_access` for an expiring user token, discards the
refresh token and stores only the short-lived credential in the encrypted
agent vault. Authorization lasts at most eight hours. Authorize again to
renew. GitHub can grant the user token metadata access across multiple
installations. Aboiteau limits its broker to the selected owner and repository
and keeps the token out of the workspace, assistant and browser.

## Verify or remove access

Use the connection check to confirm current access. A displayed connection
is a record of an earlier authorization. The broker checks
[GitHub's installation and repository lists](https://docs.github.com/en/rest/apps/installations#list-repositories-accessible-to-the-user-access-token)
again and requires the recorded installation ID and repository ID to match.
Renaming, transferring, removing or replacing a repository can require a new
authorization. The check examines up to five pages of 100 installations and
five pages of 100 repositories. It fails closed if it cannot establish the
match within these bounds.

Disconnecting a metadata connection removes the local metadata grant;
disconnecting code and publish access removes the local code credential for
that agent so later workspace operations refuse with
`GITHUB_CREDENTIAL_UNAVAILABLE` or the git proxy's credential-unavailable
response. Separately, the person can
[revoke GitHub authorization](https://docs.github.com/en/apps/using-github-apps/reviewing-and-revoking-authorization-of-github-apps).
An installation administrator can [change repository access or uninstall the App](https://docs.github.com/en/apps/using-github-apps/reviewing-and-modifying-installed-github-apps).
Those GitHub actions can also affect other authorized connections.

## Isolated checks

Run `bun test tests/github-app.test.ts tests/ui-github-access.test.ts` and
`bun run test:workers test/auth-foundation.test.ts` with synthetic fixtures.
These checks cover metadata and code/publish consent, the off-by-default
review-evidence opt-in and owner-only toggle, encrypted agent storage,
exact-repository use, two-agent isolation, revocation and replay refusal. They
do not require real keys or send traffic to GitHub. Registration, a disposable
private-repository draft-PR fixture and a real owner consent check remain
separate release steps.
