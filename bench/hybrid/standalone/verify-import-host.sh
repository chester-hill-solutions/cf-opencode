#!/bin/sh
# Exercise the installed service in an offline Linux process. Supply the pinned
# arm64 archive to verify the package with its managed Stow executable as well.
set -eu
[ "$#" -le 1 ] || { echo "usage: verify-import-host.sh [LINUX_ARM64_STOW_TGZ]" >&2; exit 2; }
archive=${1:-}
if [ -n "$archive" ]; then archive=$(realpath "$archive"); fi
repo=$(CDPATH='' cd -- "$(dirname -- "$0")/../../.." && pwd)
cd "$repo"
stage=$(mktemp -d "${TMPDIR:-/tmp}/aboiteau-import-host-package.XXXXXX")
image=$(bun -e 'import { PINNED_CHECKER_IMAGE } from "./bench/hybrid/vm/run.ts"; console.log(PINNED_CHECKER_IMAGE)')
package="$stage/package"
if [ -n "$archive" ]; then
  bun --no-install scripts/package-workspace-host.ts linux-arm64 "$archive" "$package"
else
  mkdir "$package"
  bun build --target=bun scripts/serve-workspace-import.ts --outfile="$package/import-host.js"
fi
bun build --target=bun tests/serve-workspace-import.test.ts --outfile="$stage/installation.test.js"
chmod 755 "$stage"
chmod 644 "$stage/installation.test.js"
echo "Local package: $package"
shasum -a 256 "$package/import-host.js" "$stage/installation.test.js"
run_offline() {
  docker run --pull=never --rm --init --network=none --read-only --cap-drop=ALL \
    --security-opt=no-new-privileges --user=65532:65532 --pids-limit=64 --memory=384m \
    --tmpfs /tmp:rw,exec,nosuid,nodev,size=96m,mode=1777 --mount "type=bind,src=$package,dst=/package,readonly" \
    --mount "type=bind,src=$stage,dst=/verification,readonly" \
    --workdir=/package --env=ABOITEAU_IMPORT_HOST_ARTIFACT=/package/import-host.js \
    --entrypoint=/usr/local/bin/bun "$image" --no-install "$@"
}
run_offline test /verification/installation.test.js
if [ -n "$archive" ]; then
  cp bench/hybrid/standalone/managed-linux-smoke.mjs "$stage/managed-linux-smoke.mjs"
  run_offline /verification/managed-linux-smoke.mjs
fi
