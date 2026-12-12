# Check a branch from an MCP client

Connect a client that supports [MCP Apps](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx) to the existing [branch endpoint](../README.md#connect-a-branch-client). Keep its grant in the client's secret store. Ask the client to check a granted slot using `branch_status`. For a slot named `checks`, the tool arguments are `{"slot":"checks"}`.

The card shows whether an order was accepted, the original turn's last observed progress and any attention needed. Expand **Checkpoint and revision** for the pinned commit, working branch, turn ID and last workspace checkpoint. A pending or outdated checkpoint can mean that recent changes still need to be captured.

- **Refresh status** asks the host to call the same read-only tool with the same slot. It never starts an order or polls in the background. After a grant change, request a fresh status from the client.
- **Open in Work** asks the host to open the exact turn at the deployment's HTTPS origin. Sign in with an account authorized for that workspace. Approvals stay in Work.
- Hosts without refresh or link capabilities hide the corresponding control. Clients without an app renderer still receive the existing text and structured receipt. The same five branch tools and grant restrictions apply.

## Protocol and isolation

The server advertises the stable 2026-01-26 app protocol on `/mcp/branches`. A compatible client declares `io.modelcontextprotocol/ui` in its extensions with MIME type `text/html;profile=mcp-app`. The stateless tool list exposes the optional resource through `_meta.ui.resourceUri` on `branch_status`. The host decides whether to load it and uses `resources/read` for `ui://aboiteau/branch-status/v1` on the same authenticated connection. No app is registered on the broader pilot endpoint.

Resource reads and tool calls each require an active, unexpired branch grant and a valid tenant and agent. Only the status tool permits app visibility. The host must enforce visibility and keep the grant outside the isolated view. The document requests no network access, nested frames or device permissions. It contains no order, history, token or run-specific fields. Only the deployment's HTTPS origin is supplied for validating Work links. The view gets its data after initialization from the host's tool input and result notifications.

## Work as a host

This release serves the app to compatible external hosts. Work does not render third-party apps. Its current conversation events carry text, permission and lifecycle information. They lack upstream tool definitions, structured results, call IDs and an authorized resource reader.

A Work integration needs to keep those fields bound to the original server, session, agent and turn. Require consent before loading an app. Fetch declared resources through that authorized connection with size and type checks. Use a separate-origin sandbox proxy, enforce resource CSP and permissions, verify message sources and reject unsupported requests. Recheck authority for every allowed action and dispose of views on a switch, logout or revocation. Keep a text receipt when the host cannot safely display an app.

## Local checks

Run `bun run test:workers test/mcp-apps.test.ts test/branch-mcp.test.ts test/mcp.test.ts` for the server checks. With Chromium installed, run `bun --no-env-file scripts/smoke-mcp-app.ts`. The smoke uses two synthetic browser origins and an isolated view. It needs no branch grant, deployment or provider key.
