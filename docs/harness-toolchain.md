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
  and attached at runtime by the `crab-browser` plugin. Adding it here would
  spend the 600 MB image budget and the 2 GiB execution shape on an idle
  browser.

## Browser attachment

One `crab-headless` instance per conversation, not a shared browser. The
operator exports these to the container; the plugin turns them into a local MCP
server entry and `crab-mcp` connects to that instance:

| Variable | Meaning |
|---|---|
| `CRAB_BROWSER_MCP` | absolute path to the `crab-mcp` bridge binary |
| `CRAB_BROWSER_SUPPORT_DIR` | support directory of a browser on the same host (Unix socket) |
| `CRAB_BROWSER_TCP` | `host:port` of a remote browser's authenticated bridge |
| `CRAB_BROWSER_TOKEN_FILE` | `0600` token file for `CRAB_BROWSER_TCP` |

Set either the support directory or the TCP pair, never both. The token itself
never enters the OpenCode environment; the agent's shell tools inherit that
environment, so only the file path is forwarded. Without `CRAB_BROWSER_MCP` the
plugin is not bundled and the image behaves exactly as before. The bridge
binary is not shipped in this image yet: mount or bake it in and name it.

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
