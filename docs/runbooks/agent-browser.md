# Run one CrabScape browser for a conversation

The harness image does not contain Chromium. On a standalone host, run one
`crab-headless` container per conversation, share its support directory with the
harness, and attach through the `CRAB_BROWSER_*` values. The browser is an
optional capability; a conversation without one behaves exactly as before.

This is the standalone path. Cloudflare Containers have no shared host
filesystem and no inbound port, so a deployed harness reaches the browser
through an outbound tunnel instead; see [Cloudflare or a remote
harness](#cloudflare-or-a-remote-harness).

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

A harness that cannot share a directory uses the tunnel. The image already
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
service token. Then give the Worker the tunnel inputs: the vars
`CRAB_BROWSER_ENABLED=1`, `CRAB_BROWSER_TUNNEL_HOSTNAME`,
`CRAB_BROWSER_ACCESS_CLIENT_ID` and, when not default, `CRAB_BROWSER_TUNNEL_PORT`;
the secrets `CRAB_BROWSER_ACCESS_CLIENT_SECRET` and `CRAB_BROWSER_TCP_TOKEN`. Set
them with `cf`, not `wrangler`. `CRAB_BROWSER_REQUIRED=1` is still an admission
gate: leave it unset when a missing browser should only degrade the toolset.

A tunnel ingress routes a hostname, not a port, so each conversation needs its
own hostname (or its own tunnel). The control server writes the bridge token to
a `0600` file, starts the proxy, and removes both secrets from its environment
before OpenCode starts.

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
[`rust/crab-headless/INTEGRATION.md`](https://github.com/chester-hill-solutions/crab-browser/blob/ec3c33f4/rust/crab-headless/INTEGRATION.md).
