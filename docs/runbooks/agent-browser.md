# Run one CrabScape browser for a conversation

The harness image does not contain Chromium. On a standalone host, run one
`crab-headless` container per conversation, share its support directory with the
harness, and attach through the `CRAB_BROWSER_*` values. The browser is an
optional capability; a conversation without one behaves exactly as before.

This is the standalone path. Cloudflare Containers have no shared host
filesystem and no inbound port, so they need a tunnel or sidecar that is not
implemented yet.

## Prerequisites

- Docker on the host.
- A digest-pinned `ghcr.io/chester-hill-solutions/crab-headless` image. The
  package is private today; the repository secret `CRAB_HEADLESS_PULL_TOKEN`
  holds a `read:packages` token. Authenticate before pulling:

  ```sh
  printf '%s' "$CRAB_HEADLESS_PULL_TOKEN" | docker login ghcr.io -u <github-user> --password-stdin
  ```

  This token is for the image registry only. It cannot check out the private
  `crab-browser` source; that needs a separate contents-read token.
- `crab-mcp` built for the image platform. The image workflow builds it from
  `480efa31`; locally:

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
  --image ghcr.io/chester-hill-solutions/crab-headless@sha256:... \
  --print-env
```

The command creates `/var/lib/aboiteau/browser/task-123` (`0700`, uid `1001`),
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

Use `--headed` to run a real Chromium window on the image's Xvfb display. Use
`--wait-ms 0` to skip the CLI's discovery wait; the control server still waits.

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

## Security boundary

The browser is an agent capability, not a person's private browser. The support
directory is `0700` and owned by the same uid that runs `crab-mcp` and the
agent's tools, so the agent can read the Chromium profile, cookies, audit log and
downloads. The TCP token file is `0600` for the same reason; it keeps other
users out, not the agent. Use a dedicated disposable profile, treat the browser
token as scoped to that bridge, and never reuse a personal credential as the
bridge token.

Only origins on the launch allowlist may proceed without an interactive
confirmation. A refusal is audited. The bridge has no TLS of its own; keep TCP
on loopback, an SSH tunnel or an authenticated tunnel that terminates TLS.

## Stop it

```sh
bun scripts/browser-host.ts down task-123
```

`down` uses `docker rm -f`. Container removal is the hard cleanup boundary: it
kills every Chromium and Xvfb process in the browser namespace. A direct
`SIGTERM` to a development binary can leave a macOS Chrome network helper
behind, so do not run the binary loose on a host as the supported path.

The profile lives under `<support>/chromium`. Removing the support directory
removes the browser identity; keep it only when the conversation is retained.

## Artifacts

- Screenshots are returned inline by MCP and work in every transport.
- Downloads land in `<support>/downloads/<name>`; `list_downloads` returns
  metadata only.
- Uploads read `<support>/agent-uploads/<name>` (regular file, ≤ 1 MiB, no
  symlink or traversal).
- The harness/agent copies chosen files into `/workspace` through the existing
  single writer. Stow is the durable workspace authority; the browser support
  directory is not Stow and is never mounted as the workspace.

Over a TCP bridge there is no file channel, so downloads and uploads are not
available; only inline screenshots are.

## Verify

```sh
bun scripts/browser-host.ts status task-123
curl -s -H "Authorization: Bearer $CONTROL_TOKEN" \
  http://127.0.0.1:4001/status | jq .browser
```

The upstream contract and local receipt are in
[`rust/crab-headless/INTEGRATION.md`](https://github.com/chester-hill-solutions/crab-browser/blob/480efa31/rust/crab-headless/INTEGRATION.md).

## Qualification status

**PARKED (2026-12-07).** The committed slice is locally test-qualified; it is not
end-to-end qualified. No browser container was started for this disposition, and
no private image, registry token or deploy was used.

| Check | Command | Result |
|---|---|---|
| Attachment and host units | `bun test tests/browser-attachment.test.ts tests/browser-host.test.ts` | 16 pass, 0 fail |
| Plugin units | `bun test crab-browser/server.test.ts` in `runtime/opencode` | 6 pass, 0 fail |
| Host CLI spec (no Docker) | `bun scripts/browser-host.ts up conv_qual --image <pinned> --root <tmp> --dry-run --allow-sensitive https://example.com --locale en-CA --timezone America/Toronto --user-agent Aboiteau/1.0 --proxy socks5://127.0.0.1:1080` | exit 0; spec and `docker run` argv as designed |

**Qualified locally.** `CRAB_BROWSER_*` validation, transport exclusivity, token
file mode, discovery parsing and wait (late, missing, outside socket, wrong
protocol); the plugin attaches and removes the MCP entry and forwards the token
path, not the token; the host spec and `up|down|status` Docker argv, including
read-only container flags, limits, sensitive origins and identity options.

**Unqualified or missing.**

- End-to-end attach: a real `crab-headless` container, discovery,
  `tools/list`, the 28-tool gate and a driven action. Needs Docker and the
  private image.
- Cloudflare transport: no tunnel or sidecar. Containers have no shared host
  filesystem and no inbound port.
- Installer wiring: the standalone install does not provision a browser.
- Artifact return: copy of downloads/uploads into `/workspace` is not exercised.
- Clean SIGTERM: the macOS receipt left one Chrome helper. Container removal is
  the supported cleanup; in-container teardown is not re-qualified here.
- Headed mode on Xvfb.

**Resume trigger.** A host with Docker and registry access to a digest-pinned
`crab-headless` image (or a published image), or the start of the Cloudflare
tunnel/sidecar slice. Then run `bun scripts/browser-host.ts up <conversation>
--image <pinned> --print-env`, attach the harness, and record discovery, the
tool gate, screenshot/download, and teardown.

origin/main already carries the browser tunnel and a newer browser-mcp; do not
resume this slice from this branch.
