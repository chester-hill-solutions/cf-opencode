# Harness base toolchain

What the coding container ships by default, and what it deliberately does not.
Decisions here are product decisions: an agent that lacks a tool will spend turns
discovering that, and one that has the wrong tools will spend turns installing.

## Tier 1 — always present

| Tool | Why |
|---|---|
| `git`, `gh`, `git-lfs` | clone, branch, PR; LFS because repositories surprise you |
| `bun`, `bunx`, `node`, `npm`, `npx` | all three runtimes. `npx` is an egress dependency, not a default path |
| `python3`, `uv` | `uv` instead of `pip`; resolver failures are a flail generator |
| `jq`, `yq` | JSON and YAML without writing a script |
| `ripgrep`, `fd`, `tree`, `less`, `file` | navigation; `rg` is the largest single time saver |
| `curl`, `wget`, `openssl`, `ca-certificates` | HTTP and TLS debugging |
| `tar`, `gzip`, `xz`, `zstd`, `zip`, `unzip` | archives |
| `make`, `gcc`, `g++`, `pkg-config` | native node modules fail to build without them |
| `sqlite3` | inspect local databases and tool state |
| `coreutils`, `findutils`, `procps`, `diffutils` | baseline gaps in slim images |
| `python3-openpyxl`, `csvkit` | routine exports: XLSX and CSV are a primary output, not an edge case |
| `unzip`, `zip`, `xz-utils`, `less`, `file`, `tree` | archives and inspection |

## Tier 2 — domain-relevant, cheap

- `shellcheck` — catch broken generated scripts before the user runs them.
- `psql` client only where database work is expected.

## Tier 3 — deliberately absent

- `aws-cli` (heavy; `stow-s3` already ships). Add per profile when AWS work is declared.
- `docker`, `kubectl`, `terraform` — task-specific.
- Language SDKs beyond Node and Python — installed per profile.
- `chromium` — a real browser is provisioned per conversation outside this image
  and attached at runtime by the `crab-browser` plugin, headless by default and
  `--headed` on Xvfb when a site needs it. Adding it here would spend the 600 MB
  image budget and the execution shape on an idle browser.

## Browser attachment

One `crab-headless` instance per conversation, never a shared browser. Headless
is the default. `--headed` (or `CRAB_HEADLESS_HEADED=1`) runs a real Chromium
window on the image's Xvfb display with the same 1280×800 layout and screenshots
and a non-headless user agent. Use it only where a site treats headless browsing
differently. Budget about 1 GiB per idle conversation for the browser; the 4 GiB
/ 2 CPU container defaults are ample, and headed needs the image's 512 MiB
`/tmp` tmpfs for Xvfb and Chromium (`/dev/shm` is not required). Do not add
Chromium to the harness image or mount the support directory over Docker
Desktop's virtiofs.

See the [Crab setup and verification guide](runbooks/agent-browser.md) before
configuring an isolated conversation. Set `CRAB_BROWSER_ENABLED=1` and supply the
bridge path and one endpoint. Native starts with Off or Filtered Internet
withhold the attachment because Chromium runs outside the workspace network
policy. A required browser blocks a restricted start.

| Variable | Meaning |
|---|---|
| `CRAB_BROWSER_MCP` | absolute path to the `crab-mcp` bridge binary |
| `CRAB_BROWSER_SUPPORT_DIR` | support directory of a browser on the same host (Unix socket) |
| `CRAB_BROWSER_TCP` | `host:port` of a remote browser's authenticated bridge |
| `CRAB_BROWSER_TOKEN_FILE` | `0600` token file for `CRAB_BROWSER_TCP` |

**Tunnel transport.** When the harness cannot share a directory with the
browser — Cloudflare Containers, or any host without a usable bind mount — set
`CRAB_BROWSER_TUNNEL_HOSTNAME`. The control server then runs `cloudflared
access tcp` on loopback and derives `CRAB_BROWSER_TCP` and
`CRAB_BROWSER_TOKEN_FILE` itself, so the operator never writes a socket path.
The image carries a pinned `cloudflared`; the browser bridge still checks its own
token.

| Variable | Meaning |
|---|---|
| `CRAB_BROWSER_TUNNEL_HOSTNAME` | Access-protected hostname routed to the browser's TCP bridge |
| `CRAB_BROWSER_TUNNEL_PORT` | loopback port for the local proxy; default `18765` |
| `CRAB_BROWSER_ACCESS_CLIENT_ID`, `CRAB_BROWSER_ACCESS_CLIENT_SECRET` | Access service token, set together |
| `CRAB_BROWSER_TCP_TOKEN` | browser bridge token, written to a `0600` file |

The Worker forwards exactly these names into the container. The control server
deletes the bridge token and the Access secret from its own environment once the
proxy is up, so an agent shell cannot inherit them.

Set either the support directory or the TCP pair, never both. The token itself
never enters the OpenCode environment; the agent's shell tools inherit that
environment, so only the file path is forwarded. Without `CRAB_BROWSER_MCP` the
plugin is not bundled. The bridge is optional at build time. Verify its
presence in the image with `crab-mcp --version` before enabling attachment.

The support directory is ephemeral local runtime state, not the workspace and
not Stow. Stow is an S3 service over the local `/workspace`, so it cannot hold
the Unix socket or Chromium's profile; only artifacts the harness deliberately
copies into `/workspace` become durable.

**Harness supervision.** With `CRAB_BROWSER_ENABLED=1`, the control server
validates the four values, waits for `rust-agent-headless.json`, clears a stale
attachment and reports `browser` in `/status`. `CRAB_BROWSER_REQUIRED=1` makes a
failure refuse `/start`; otherwise the browser is a degraded capability. On a
standalone host, `bun scripts/browser-host.ts up|down|status <conversation>
--image <digest>` provisions the per-conversation container and prints the
environment; mount the same support directory into the harness. Build the bridge
with `bash scripts/build-crab-mcp.sh <crab-browser-checkout>`; the image installs
`vendor/crab-mcp/crab-mcp` when present, and the image workflow builds it from
the pinned commit. See the [standalone browser runbook](runbooks/agent-browser.md).

**Shared directory: same numeric uid.** `crab-headless` creates `run-<pid>/` as
`0700` and `read.sock` and the discovery file as `0600`. The browser and
`crab-mcp` must run as the same numeric uid; a group does not grant socket
access. The harness runs as UID 1001, so run the browser as `--user 1001:1001`
with `HOME=/tmp` and pre-create the mounted volume for that uid. The support
directory may be mounted at a different path; `crab-mcp` rebuilds the
`run-<pid>/read.sock` tail under its own mount.

**TCP when there is no shared filesystem.** Run
`crab-headless --tcp 127.0.0.1:PORT --tcp-token-file <file>` and attach with
`crab-mcp --tcp <host:port> --token-file <file>`. The bridge is loopback-only by
default, has no TLS, and refuses a non-loopback bind without the token and
`--tcp-allow-remote`. Keep the token out of argv. On Cloudflare Containers there
is no shared host filesystem and no inbound port: use an outbound tunnel (for
example Cloudflare Tunnel with an Access service token) or a sidecar in the same
container namespace. TCP carries MCP but not file bytes; downloads and
`upload_file` need the shared directory. Screenshots are inline and work over
both transports.

**Readiness, exit and restart.** Wait for the discovery file
(`rust-agent-headless.json`), then use
`crab-headless --probe --support-dir <dir>` or `crab-mcp` plus `tools/list`.
`crab-mcp --check` only proves the socket accepts, not that the renderer is
alive. Discovery takes about 0.8–1.6 s; allow 15 s, or 30 s for a cold page on a
slow host. Exit codes: `0` clean, `1` startup/usage/endpoint error, `70`
Chromium exited. On `70`, restart the instance and reconnect. A stale discovery
file is safe to replace only when its socket refuses; never delete a live one.

**Catalogue and artifacts.** `tools/list` advertises 70 descriptors;
`capabilities` reports the 28 executable tools. Compare the 28 names, require
the verbs the turn uses (`navigate`, `get_page_text`, `screenshot`, `close_tab`,
...), and treat a missing verb as "browser unavailable for this conversation",
not a failure of admission or settlement. `screenshot` returns inline base64 PNG
(default long edge 1200, 8 MiB cap). Downloads land in
`<support>/downloads/<name>`; `list_downloads` reports metadata only.
`upload_file` takes a plain file name and reads
`<support>/agent-uploads/<name>` (regular file, ≤ 1 MiB, no symlink or
traversal). Downloads and uploads therefore require the shared directory.

**Isolation and teardown.** One support directory is one browser, one profile
and one audit log (`<support>/rust-agent-audit.jsonl`, `0600`, digest-only, no
page content). A second live endpoint in the same directory is refused.
SIGTERM/SIGINT closes the browser, removes the discovery file and socket, and
exits `0`; `docker stop` therefore exits `0`. `SIGKILL` exits `137` and may
leave a stale socket, which the next start replaces only when it refuses.

**Version pin.** Pin the image by digest, not `:latest`. Build `crab-mcp` from
the same commit as the image with
`cargo build --release -p crab-mcp --locked`, or take the private
`crab-mcp-0.1.0-linux-amd64.tar.gz` release asset; both report `0.1.0` today
and carry the same tool contract. The discovery `protocol_version` is `1`;
`crab-mcp` relays it without enforcing it. The upstream contract is
[`rust/crab-headless/INTEGRATION.md`](https://github.com/chester-hill-solutions/crab-browser/blob/ec3c33f4/rust/crab-headless/INTEGRATION.md).

## Principles

1. **Versions are stated, not guessed.** Pin at build and expose through the
   capability manifest (`harness context`), so the prompt can name real versions.
   A hardcoded list in prose drifts the moment the image changes.
2. **Assert in CI.** A check runs `command -v` for every promised tool and fails
   the build if one disappears. Otherwise "fixed toolset" is a claim the agent
   discovers is false at the worst moment.
3. **`npx` is not a critical path.** Preinstall CLIs the harness depends on;
   `npx` only works while the registry is reachable.
4. **Missing tool means report, not install.** The workspace brief already says
   so; the image should make that rare rather than make it the routine.
