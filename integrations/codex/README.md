# Aboiteau for Codex

This local plugin provides a workflow for submitting an Aboiteau turn, checking
its status, and reading its result from a Codex chat. Connect the Aboiteau MCP
server separately so each Codex host can use its own instance and credential.

## Connect Aboiteau

Enable `MCP_ENABLED=1` on the Aboiteau Worker and mint a per-tenant hashed
API key with the capabilities this host needs (for example
`conversations:read` and `conversations:submit`) under
`/api/tenants/<tenantID>/keys`. The key must address tenant-namespaced
conversations such as `tenant:<tenantID>:agent:<agentID>:...`. Add a Streamable
HTTP server named `aboiteau` to Codex. Supply the tenant key through the
environment variable already populated by your local secret configuration;
never use the operator token or a shared legacy credential here.

```toml
[mcp_servers.aboiteau]
url = "https://your-aboiteau-worker.example.com/mcp"
bearer_token_env_var = "ABOITEAU_API_KEY"
default_tools_approval_mode = "prompt"
```

Put the server entry in your trusted project configuration or Codex user
configuration. Restart the Codex host after adding the server. Open a fresh
chat and use `/mcp` to verify the connection.

## Install the workflow

From the repository root, register the local marketplace and install the plugin.

```sh
codex plugin marketplace add ./integrations/codex
codex plugin add aboiteau@aboiteau-local
```

You can also install **Aboiteau** from its marketplace in the desktop Plugins
Directory once the marketplace is registered. Use the `aboiteau-work` skill in
a new chat with an Aboiteau conversation key and, for existing work, its turn ID.
When `submit` returns a `workURL`, another authorized browser can use it to
open that exact turn in Work.

To check a proposed PR review condition, ask the skill to preview a PR by
number in the repository selected for that Work conversation. Supply the
reviewer or team’s numeric GitHub ID, target branch, and any required labels.
The `preview_github_review` MCP tool returns a match reason and the exact head
commit observed on GitHub. A preview has no effect on agent runs or GitHub.

For scheduled runs, copy the turn ID from **Daily runs** in Aboiteau Workspace.
Ask Codex to check that turn's status and read the result. The Worker calculates
and persists the schedule in application code and wakes the conversation using
its Durable Object alarm.

[Codex MCP setup](https://learn.chatgpt.com/docs/extend/mcp) ·
[Local plugin marketplaces](https://developers.openai.com/plugins/build/plugins#build-your-own-curated-plugin-list)
