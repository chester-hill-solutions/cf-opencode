# CrabScape headless attachment — local receipt (2026-12-02)

**Scope.** One native macOS run of CrabScape's integration receipt against the
pinned source at `480efa31`. This is not the Linux image, not a headed run and
not an Aboiteau end-to-end qualification.

## Command

```sh
cd /path/to/crab-browser
cargo +1.99.1 build --manifest-path rust/Cargo.toml -p crab-headless -p crab-mcp
python3 rust/crab-headless/integration_receipt.py \
  --headless rust/target/debug/crab-headless \
  --mcp rust/target/debug/crab-mcp
```

Environment: macOS arm64, Google Chrome `158.0.8127.91`, debug binaries.

## Result

| Check | Result |
|---|---|
| Discovery | 2,052 ms; `protocol_version: 1`, `scope: headless-agent-browser` |
| Modes | run dir `0700`, socket `0600` |
| `crab-mcp --check` | exit `0` in 7 ms |
| Tools | 28 executable, 70 advertised |
| Identity | `HeadlessChrome/158`, `America/Toronto`, `en-CA` |
| Screenshot | inline base64 PNG, 2,939 B, 400×250 |
| Download | `<support>/downloads/receipt.txt`, 21 B |
| Close tab | closed `si_headless_1` |
| SIGTERM | exit `0`; discovery and socket removed |
| Resident memory | 957,088 KiB summed native RSS (upper bound) |

## Teardown finding

The receipt asserts no browser process remains within five seconds. It failed:
one Chrome network-service helper (`--utility-sub-type=network.mojom.NetworkService`)
survived with parent PID 1 and the run's `--user-data-dir`, and was still present
after a further two seconds. It had to be killed manually.

This does not invalidate the container path: removing the browser container
kills every process in its namespace. It does mean a direct `SIGTERM` to a loose
development binary is not a sufficient cleanup guarantee. The supported host
path runs the browser in its own container and uses `docker rm -f` (see the
[standalone browser runbook](../runbooks/agent-browser.md)).

Linux CI in the upstream repository asserts that Xvfb and browser processes are
gone; that receipt is separate and was not rerun here.

## Limits

- Native macOS debug build, not the pinned Linux image.
- Headed mode was not run locally.
- No Aboiteau control server, OpenCode turn, workspace artifact copy or Cloudflare
  transport was exercised.
