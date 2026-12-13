# Connect GitHub to an agent

A workspace owner can check whether GitHub still grants access to the
metadata for one repository. The owner signs in to Aboiteau as usual.
Connecting GitHub does not sign the person in, match an email, create a
membership, grant code access, select a checkout, run work, push, or publish.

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

Disconnecting removes the local connection. Separately, the person can
[revoke GitHub authorization](https://docs.github.com/en/apps/using-github-apps/reviewing-and-revoking-authorization-of-github-apps).
An installation administrator can [change repository access or uninstall the App](https://docs.github.com/en/apps/using-github-apps/reviewing-and-modifying-installed-github-apps).
Those GitHub actions can also affect other authorized connections.

## Isolated checks

Run `bun test tests/github-app.test.ts` and
`bun run test:workers test/auth-foundation.test.ts` with synthetic fixtures.
These checks do not require real keys or send traffic to GitHub. Registration
and a real owner consent check are separate release steps.
