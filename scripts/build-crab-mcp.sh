#!/usr/bin/env bash
# Build the crab-mcp stdio bridge from a pinned crab-browser checkout.
#
#   bash scripts/build-crab-mcp.sh [crab-browser-checkout] [output]
#
# The default output is vendor/crab-mcp/crab-mcp, which the Dockerfile installs
# when present. A missing binary keeps the browser capability disabled; it is
# not an image-build failure.
set -euo pipefail

REPO="${1:-${CRAB_BROWSER_REPO:-}}"
OUT="${2:-vendor/crab-mcp/crab-mcp}"
COMMIT="${CRAB_BROWSER_COMMIT:-480efa315412f480294b9366c180aa5a02594382}"
TOOLCHAIN="${CRAB_BROWSER_RUST_TOOLCHAIN:-1.99.1}"

if [[ -z "$REPO" ]]; then
  echo "usage: $0 <crab-browser-checkout> [output]" >&2
  echo "or set CRAB_BROWSER_REPO" >&2
  exit 2
fi
if [[ ! -f "$REPO/rust/crab-mcp/Cargo.toml" ]]; then
  echo "not a crab-browser checkout: $REPO" >&2
  exit 2
fi

actual="$(git -C "$REPO" rev-parse HEAD)"
if [[ "$actual" != "$COMMIT" ]]; then
  echo "crab-browser is at $actual; expected $COMMIT" >&2
  exit 1
fi

if [[ "${CRAB_BROWSER_ALLOW_DIRTY:-0}" != "1" ]] && [[ -n "$(git -C "$REPO" status --porcelain -- rust/crab-mcp)" ]]; then
  echo "crab-mcp has uncommitted changes; commit them or set CRAB_BROWSER_ALLOW_DIRTY=1" >&2
  exit 1
fi

mkdir -p "$(dirname "$OUT")"
cargo "+${TOOLCHAIN}" build --release --locked \
  --manifest-path "$REPO/rust/Cargo.toml" -p crab-mcp

install -m 0755 "$REPO/rust/target/release/crab-mcp" "$OUT"
if command -v sha256sum >/dev/null 2>&1; then
  sha256sum "$OUT" > "$OUT.sha256"
else
  shasum -a 256 "$OUT" > "$OUT.sha256"
fi
"$OUT" --version > "$OUT.version"
echo "built $OUT"
cat "$OUT.sha256"
cat "$OUT.version"
