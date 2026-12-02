# Crab browser pins — conversation bridge and headless image

The conversation image that carries `crab-mcp` and the external `crab-headless`
container that provides Chromium are pinned separately and must agree on the
tool contract. Both moved on 2026-12-02.

| Artifact | Pin | Source |
| --- | --- | --- |
| Conversation image (base and evented) | `sha256:b0d1e6e3b0a5bac0cb264360749bc7d4278a568275226bb3576be88ead423a29` | Image workflow [run 46977708550](https://github.com/chester-hill-solutions/cf-opencode/actions/runs/46977708550) on merge `fda221f`; both variants in `wrangler.jsonc` |
| Bridge source | `ec3c33f4d6274acb014079536fa81226a8314ae7` | `CRAB_BROWSER_COMMIT` in `.github/workflows/image.yml` |
| `crab-mcp` release asset | `crab-mcp-0.1.0-linux-amd64.tar.gz`, `sha256:40574452aa966607f560c9e8f14b0eb1d0dda674ede2c9a10773e115c6cecc70` | [CrabScape v0.1.0](https://github.com/chester-hill-solutions/crab-browser/releases/tag/v0.1.0) |
| Headless image | `ghcr.io/chester-hill-solutions/crab-headless@sha256:519b825d48a61b4a1c4b097e703bd75a97269048b928d8c94dfc6aad462b70ad` (`sha-ec3c33f`) | [run 46981837022](https://github.com/chester-hill-solutions/crab-browser/actions/runs/46981837022) |

The deployed Worker ran version 140 with both conversation variants on the
digest above and answered `/health` with 200 at deploy time.

## Why the bridge pin moved

The MCP tool contract advertises an `outputSchema` that requires `tool`,
`provenance` and `data`. Error results returned only `code`, `hint` and
`retryable`, so a strict client replaced the real failure — a screenshot
timeout, for example — with an output-schema error. The fix at `6e2050cb`
(merged in [PR #113](https://github.com/chester-hill-solutions/crab-browser/pull/113)
as `ec3c33f4`) puts the required fields in the error envelope and names the
actual tool. Tests cover an unknown tool, a denied call and an oversized reply.

The conversation image is pinned to the same commit so a rebuild cannot
reintroduce the old envelope. The previously deployed digest `b0d1e6…` was
built from `480efa31`; it is unaffected at runtime because the browser service
is external, but it would carry the old bridge into any image rebuilt from that
pin.

## Bridge and browser run together

A native macOS run of the headless agent path used the fixed bridge:

| Check | Result |
| --- | --- |
| Model | `opencode/deepseek-v4.1-flash` |
| Tools exercised | `crab-browser_open_tab`, `navigate`, `get_page_text`, `screenshot` |
| Page text | `hello` |
| Screenshot | 20,014 B PNG at 1200×750, default settings |
| Exit | `0`, no output-schema error |

The direct error probe returned `tool`, `provenance` and a string `data`.
Upstream `rust` and `headless-linux` CI passed on the same commit, including
the real page/PNG smoke and the headed Xvfb smoke.

## Limits

- The agent run used the native macOS build, not the published Linux image.
- No standalone browser container was provisioned for this receipt; the
  qualification host has no Docker. The runbook carries the digest pin, but the
  end-to-end standalone run is still open.
- Cloudflare transport, download/upload flow and headed Aboiteau qualification
  are unchanged and still open.
