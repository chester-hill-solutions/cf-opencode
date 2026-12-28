# Use CrabScape for a web task

Crab gives an agent a dedicated Chromium session. Use it to test a rendered
page, check a form or capture a screenshot. Work is the web client you use
to talk to the agent. It does not give the agent your browser or logins.

**Availability.** The checked-in deployment leaves Crab off. An operator
must provision a separate browser and attach its bridge to a trusted
conversation. There is no Settings switch or automatic provisioning. A
successful image build can omit the private bridge. Hosted end-to-end
qualification is still open.

**Standalone release target.** The [R2-11 plan](../roadmap.md#agent-browser)
requires the standard distribution to include the pinned browser and compatible
bridge for offline installation and on-demand startup. The manual steps below
describe current tooling. The minimal rehearsal remains browser-free. Withhold
access wherever the browser host cannot enforce the conversation’s egress policy.

## Try it in Work

Try this request in the conversation with the attached browser.

> Check Crab’s capabilities first. In a new tab, open our approved test
> page, select the monthly option, and report the displayed price. Capture
> a screenshot, close the tab and stop before submitting the form. If Crab
> is unavailable, stop and tell me which capability is missing.

The page must be reachable from the **browser host**. Its loopback address
belongs to that host or container. A development server on the agent’s
`localhost` needs a separate, authorized preview route.

The pinned MCP bridge advertises 70 tool descriptions. The browser’s
`capabilities` response identifies 28 executable tools, including
`capabilities` itself. Check the names needed for the task each time.
If the Code Mode catalogue is partial, use `search` inside `execute` to
find `capabilities` in the `crab-browser` namespace. Call it before trying
a page operation. A listed tool can belong to a different browser mode.

| Task | Available operations |
| --- | --- |
| Navigate | Open and close the connection’s own tabs, navigate and wait for a page or selector. |
| Inspect | Read rendered text, DOM outlines, frames and console output. Find element handles. |
| Interact | Click, fill, select, press keys and scroll. |
| Collect evidence | Capture an inline PNG. Shared storage is needed to retrieve downloads and stage uploads. |

Desktop bookmarks, browsing history and arbitrary JavaScript execution are
outside this tool set. Headless is the default. Headed mode uses Chromium
on a virtual Xvfb display. Neither mode provides a live view or human
takeover in Work. Ask the agent to stop at a sign-in or sensitive action
that needs you. Never paste cookies, passwords or codes into the prompt.

## Before enabling Crab

- **Dedicate one browser, endpoint and profile to one conversation.**
  The Worker reads deployment-wide connection values. It does not allocate
  separate endpoints for ordinary conversations. Use an isolated deployment
  serving one conversation or provision each harness independently. A shared
  hostname and token would also share the session. Delegated branch slots
  receive no browser settings. The feedback investigator omits the plugin.
- **Check Internet access.** The workspace interceptor cannot filter requests
  made by a separate Chromium process. On new native workspace starts,
  including snapshot starts, **Off** and **Filtered** withhold the browser connection
  and credentials. A required attachment blocks those starts. **On** permits
  attachment when configured. Restrict access on the browser host itself.
  Retire any older attached runtimes and profiles before relying on a new
  policy. The standalone browser host does not inherit Worker settings.
- **Treat page data as untrusted.** Page contents can include instructions
  or private information. Screenshots and text returned to the agent can
  reach its model provider and conversation history. Use disposable test
  accounts, limit external actions and avoid sensitive production pages.

## Prerequisites

- Docker on the host.
- A host root the browser uid can write. The container runs as uid `1001`, so
  the support directory it mounts must be owned by that uid. Run `up` as root
  (it creates each conversation directory as `1001:1001`) or as uid `1001`
  itself:

  ```sh
  sudo install -d -o 1001 -g 1001 -m 0700 /var/lib/aboiteau/browser
  ```

  Docker Desktop on macOS maps ownership, so a local run works as any user.
- A digest-pinned `ghcr.io/chester-hill-solutions/crab-headless` image. The
  package is private today; the repository secret `CRAB_HEADLESS_PULL_TOKEN`
  holds a `read:packages` token. Authenticate before pulling:

  ```sh
  printf '%s' "$CRAB_HEADLESS_PULL_TOKEN" | docker login ghcr.io -u <github-user> --password-stdin
  ```

  This token is for the image registry only. It cannot check out the private
  `crab-browser` source; that needs a separate contents-read token.

  Pinned build (`sha-ec3c33f`, 2026-12-02):

  ```sh
  ghcr.io/chester-hill-solutions/crab-headless@sha256:519b825d48a61b4a1c4b097e703bd75a97269048b928d8c94dfc6aad462b70ad
  ```
- `crab-mcp` built for the image platform. The image workflow builds it from
  `ec3c33f4`; locally:

  ```sh
  bash scripts/build-crab-mcp.sh /path/to/crab-browser
  docker build -t aboiteau-conversation .
  ```

  The Dockerfile installs `vendor/crab-mcp/crab-mcp` when present and rejects a
  non-Linux binary. A macOS build will not run in the Linux image.

  The image workflow checks out `crab-browser` at the pinned commit and builds
  the bridge. If the repository is private, set `CRAB_BROWSER_TOKEN` with
  `contents:read` access; without it the workflow warns and builds an image with
  the browser disabled. `CRAB_HEADLESS_PULL_TOKEN` is separate and only pulls
  the browser image at runtime. Verify the installed bridge:

  ```sh
  docker run --rm --entrypoint crab-mcp <image> --version
  ```

## Start a conversation browser

```sh
export CRAB_BROWSER_HOST_ROOT=/var/lib/aboiteau/browser
bun scripts/browser-host.ts up task-123 \
  --image ghcr.io/chester-hill-solutions/crab-headless@sha256:519b825d48a61b4a1c4b097e703bd75a97269048b928d8c94dfc6aad462b70ad \
  --print-env
```

The command creates `/var/lib/aboiteau/browser/task-123` (`0700`, uid `1001`
when `up` runs as root),
starts one read-only container with only `/data` writable, waits for
`rust-agent-headless.json`, and prints:

```sh
export CRAB_BROWSER_ENABLED=1
export CRAB_BROWSER_MODE=headless
export CRAB_BROWSER_MCP=/usr/local/bin/crab-mcp
export CRAB_BROWSER_SUPPORT_DIR=/var/lib/aboiteau/browser/task-123
```

Mount that support directory into the harness container at the same path and
start the conversation with those values. The control server validates the
endpoint, waits for discovery, and reports `browser` in `/status`:

```json
{ "enabled": true, "ready": true, "mode": "headless", "transport": "support-dir" }
```

The control server checks the browser’s discovery record against the mounted
socket. The host resolves the browser container’s `/data/run-<pid>/read.sock`
inside the conversation’s support directory. It rejects paths outside that
directory. A ready status does not establish that OpenCode loaded the plugin
or that Chromium rendered a page. Follow the [verification steps](#verify).

Use `--headed` to run a real Chromium window on the image's Xvfb display. Use
`--wait-ms 0` to skip the CLI's discovery wait; the control server still waits.

The support-directory transport needs a real Unix socket in `/data`. Docker
Desktop for macOS maps bind mounts through a VM and the container cannot create
that socket (`Invalid argument`). For a local check, keep `/data` on a Docker
volume and use the TCP transport instead:

```sh
docker volume create aboiteau-browser-check
docker run --rm -v aboiteau-browser-check:/data -p 127.0.0.1:18765:18765 \
  <image> --agent --support-dir /data --chrome /usr/bin/chromium \
  --tcp 0.0.0.0:18765 --tcp-allow-remote --tcp-token-file /data/tcp.token
```

The token file is `0600`, at least 16 bytes, and readable inside the container;
the volume root must be owned by the container uid. Attach with
`crab-mcp --tcp 127.0.0.1:18765 --token-file <file>`. Linux hosts with native
bind mounts are not affected.

Identity and sensitive origins are launch-time flags:

```sh
bun scripts/browser-host.ts up task-123 --image ... \
  --locale en-CA --timezone America/Toronto \
  --user-agent "Aboiteau/1.0" --proxy socks5://127.0.0.1:1080 \
  --allow-sensitive https://bank.example
```

`--allow-sensitive` is repeatable and accepts exact `http(s)://host[:port]`
origins only. It is the operator's approval for unattended access; there is no
per-action prompt inside headless mode. Proxies must not carry inline
credentials.

## Cloudflare or a remote harness

For a single isolated conversation without shared storage, the harness can
connect to a separately provisioned TCP endpoint through a tunnel. The image already
contains a pinned `cloudflared`; the browser host needs no inbound port.

On the browser host, run one tunnel per conversation and route its hostname to
the bridge:

```yaml
tunnel: <tunnel-id>
credentials-file: /etc/cloudflared/<tunnel-id>.json
ingress:
  - hostname: browser-task-123.example.com
    service: tcp://127.0.0.1:18765
  - service: http_status:404
```

Protect that hostname with an Access application whose policy admits only a
service token. Then give the isolated Worker the vars
`CRAB_BROWSER_ENABLED=1`, `CRAB_BROWSER_TUNNEL_HOSTNAME`,
`CRAB_BROWSER_ACCESS_CLIENT_ID` and, when not default, `CRAB_BROWSER_TUNNEL_PORT`;
the secrets `CRAB_BROWSER_ACCESS_CLIENT_SECRET` and `CRAB_BROWSER_TCP_TOKEN`. Set
them with `cf`. Leave `CRAB_BROWSER_REQUIRED` unset when the browser is optional.

A tunnel ingress routes a hostname, not a port, so each conversation needs its
own hostname (or its own tunnel). The control server writes the bridge token to
a `0600` file, starts the proxy and removes the inline secrets from its
environment before OpenCode starts. TCP readiness here means the configuration
passed validation and the local proxy opened. It does not verify the remote
browser token, MCP response or renderer.

## Security boundary

The browser is an agent capability, not a person's private browser. The support
directory is `0700` and owned by the same uid that runs `crab-mcp` and the
agent's tools, so the agent can read the Chromium profile, cookies, audit log and
downloads. The TCP token file is `0600` for the same reason; it keeps other
users out, not the agent. Use a dedicated disposable profile, treat the browser
token as scoped to that bridge, and never reuse a personal credential as the
bridge token.

For URLs classified as sensitive, an origin outside the operator’s list
returns `confirmation_required`. The headless endpoint cannot prompt someone
to approve it. The list grants unattended access to matching sensitive origins
and does not restrict ordinary network destinations. The browser records
allowed, denied and failed calls in `<support>/rust-agent-audit.jsonl`. The bridge has no TLS of its own; keep TCP
on loopback, an SSH tunnel or an authenticated tunnel that terminates TLS.

## Stop it

```sh
bun scripts/browser-host.ts down task-123
```

`down` uses `docker rm -f`. Container removal is the hard cleanup boundary: it
kills every Chromium and Xvfb process in the browser namespace. A direct
`SIGTERM` to a development binary can leave a macOS Chrome network helper
behind, so do not run the binary loose on a host as the supported path.

Stopping the container leaves the profile in `<support>/chromium` along
with downloads, upload staging and the audit log in the support directory.
Retain them only for the same conversation within its retention policy.
Revoke tunnel credentials and remove the disposable profile when finished.
A workspace checkpoint does not restore a live tab or this profile.

## Artifacts

- Screenshots are returned inline by MCP and work in every transport.
- Downloads land in `<support>/downloads/<name>`; `list_downloads` returns
  metadata only.
- Uploads read `<support>/agent-uploads/<name>` (regular file, ≤ 1 MiB, no
  symlink or traversal).
- Only files explicitly copied into `/workspace` become durable artifacts.
  Keep the browser support directory outside the workspace.

Over a TCP bridge there is no file channel, so downloads and uploads are not
available; only inline screenshots are.

## Verify

For a shared directory, check the container on the browser host. Query
`/status` from the trusted control host for either transport. Keep the
control token out of the agent session.

```sh
bun scripts/browser-host.ts status task-123
curl -s -H "Authorization: Bearer $CONTROL_TOKEN" \
  http://127.0.0.1:4001/status | jq .browser
```

1. Check the managed endpoint and the installed bridge. A missing optional
   attachment leaves ordinary work available. With `CRAB_BROWSER_ENABLED=1`
   and `CRAB_BROWSER_REQUIRED=1`, a missing binary or failed local setup
   blocks startup.
2. From the attached conversation, request `capabilities` and compare its
   names with the operations you need. If no tools appear, check the plugin
   loader in the deployed OpenCode image and its MCP registration. A TCP
   connection alone cannot verify that the correct browser answered.
3. Try a page containing only synthetic data, verify a visible change after a
   click, capture an inline PNG and close the tab. Verify the download and
   upload path separately before relying on files.

**Local check, 2026-12-12.** A disposable macOS session using the sibling
checkout’s existing `crab-headless` and `crab-mcp` binaries reported 28
executable tools and 70 descriptors. Clicking a button on a local data page
changed its text to `42`. The check read that text, verified a 400×250 PNG
and closed the tab. The separate loopback download check timed out with
both debug and release bridges. A Chrome helper outlived the five-second
teardown check but was gone on reinspection. This check covered the native
bridge, without an Aboiteau model turn, Linux container or Cloudflare tunnel.

**OpenCode registration.** A separate local check combined the
[startup candidate at b2a755e](https://github.com/chester-hill-solutions/cf-opencode/commit/b2a755e)
with the native bridge, a temporary Chromium profile and an isolated
streaming provider. OpenCode 2.4.2 reported `crab-browser` connected.
The first model request had 12 direct tools in the temporary workspace.
Crab added zero direct tools. Its Code Mode catalogue showed just one
of 70 descriptors, `answer_turn`, which the headless service does not
implement. The client must discover the executable subset. Older images
using plugin file paths instead of directories can fail to load the
plugin. Verify the exact image before enabling it.

See the [earlier image and headed-mode checks](../evidence/crab-browser-pin-2026-12-02.md)
and the pinned upstream contract in
[`rust/crab-headless/INTEGRATION.md`](https://github.com/chester-hill-solutions/crab-browser/blob/ec3c33f4/rust/crab-headless/INTEGRATION.md).
