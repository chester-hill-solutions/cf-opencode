#!/bin/sh
set -eu
case "${1:-}" in harness|product|conversation|private-import|mixed|writer|public-writer|storage) profile=$1 ;; *) echo 'Usage: run-local.sh harness|product|conversation|private-import|mixed|writer|public-writer|storage' >&2; exit 2 ;; esac
if [ "$profile" = mixed ] || [ "$profile" = public-writer ]; then : "${HYBRID_CHECK_IMAGE:?set HYBRID_CHECK_IMAGE to the exact local checker image ID}"; fi
bench=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
repo=$(CDPATH='' cd -- "$bench/../.." && pwd)
work=$(mktemp -d "${TMPDIR:-/tmp}/aboiteau-hybrid-$profile.XXXXXX")
echo "Disposable fixture: $work" >&2
cd "$work"
stage_stow() {
  mkdir -p assets
  cp "$bench/storage/worker.js" "$bench/storage/contract.mjs" "$bench/storage/backup.mjs" "$bench/storage/workspace-api.mjs" "$repo/runtime/stow/workspace.mjs" "$repo/runtime/stow/workspace-core.mjs" "$repo/runtime/stow/workspace-format.mjs" "$repo/runtime/stow/workspace-writers.mjs" "$bench/storage/content-adapter.ts" "$bench/storage/wrangler.json" .
  cp node_modules/@chester-hill-solutions/stow-s3/dist/wasm_exec.js node_modules/@chester-hill-solutions/stow-s3/dist/stow-runtime.wasm assets/
}
package=$profile
verifier=verify.mjs
case "$profile" in
  product|conversation|mixed|writer|public-writer) package=harness; verifier="$profile-verify.mjs" ;;
  private-import) package=harness; verifier=repository-import-public-verify.mjs ;;
esac
verifier_path="$bench/$package/$verifier"
cp "$bench/$package/package.json" "$bench/$package/bun.lock" .
bun install --frozen-lockfile --ignore-scripts --registry https://registry.npmjs.org >&2
case "$profile" in
  harness|product|conversation|private-import|mixed|writer|public-writer)
    candidate="$work/bench/hybrid/harness"
    mkdir -p "$candidate" node_modules/@chester-hill-solutions
    cp "$bench"/harness/*.ts "$bench"/harness/wrangler*.json "$candidate/"
    cp -R "$repo/src" src
    # Settings uses the same pinned Vault package as the application.
    ln -s "$repo/node_modules/@chester-hill-solutions/vault" node_modules/@chester-hill-solutions/vault
    if [ "$profile" != harness ]; then
      mkdir -p bench/comparison stow
      cp "$repo/bench/comparison/fixtures.ts" bench/comparison/
      (
        cd stow
        cp "$bench/storage/bun.lock" "$bench/storage/package.json" .
        if [ -n "${STOW_FIXTURE_CACHE:-}" ]; then export BUN_INSTALL_CACHE_DIR="$STOW_FIXTURE_CACHE"; fi
        bun install --frozen-lockfile --ignore-scripts --registry https://registry.npmjs.org >&2
        stage_stow
      )
    fi
    if [ "$profile" = mixed ] || [ "$profile" = writer ] || [ "$profile" = public-writer ]; then
      mkdir -p scripts/lib scripts/native-storage-qualification bench/hybrid/vm
      cp "$repo"/bench/comparison/prepare.ts "$repo"/bench/comparison/protocol.ts "$repo"/bench/comparison/oracle.ts bench/comparison/
      cp "$repo/scripts/native-storage-qualification/artifact.ts" scripts/native-storage-qualification/
      cp "$repo/workspace-check-snapshot.ts" "$repo/workspace-repository.ts" "$repo/workspace-sync.ts" .
      cp "$repo/scripts/workspace-check-runner.ts" "$repo/scripts/workspace-check-docker.ts" "$repo/scripts/workspace-check-machine.ts" scripts/
      cp "$repo/scripts/native-workspace-writer.ts" scripts/
      cp "$repo/scripts/native-writer-collection.ts" scripts/
      cp "$repo/scripts/lib/workspace-api.ts" scripts/lib/
      cp "$bench/vm/run.ts" "$bench/vm/guest-init.go" "$bench/vm/prepare.go" bench/hybrid/vm/
      cp "$bench/acceptance.json" bench/hybrid/
    fi
    if [ "$profile" = writer ] || [ "$profile" = public-writer ]; then
      ln -s "$repo/node_modules/wrangler" node_modules/wrangler
      cp "$verifier_path" "$candidate/$verifier"
      verifier_path="$candidate/$verifier"
    fi
    ;;
  storage)
    candidate=$work
    stage_stow
    ;;
esac
env -i PATH="$PATH" TMPDIR="$work" STOW_FIXTURE_CACHE="$work/stow" HYBRID_CHECK_IMAGE="${HYBRID_CHECK_IMAGE:-}" HYBRID_LOSE_CHECK_ACK="${HYBRID_LOSE_CHECK_ACK:-}" \
  HYBRID_CHECK_VM="${HYBRID_CHECK_VM:-}" \
  HYBRID_WRITER_FAILURE="${HYBRID_WRITER_FAILURE:-}" \
  HYBRID_PUBLIC_WRITER_REVOKE="${HYBRID_PUBLIC_WRITER_REVOKE:-}" \
  HYBRID_RESTART_HARNESS="${HYBRID_RESTART_HARNESS:-}" \
  WRANGLER_SEND_METRICS=false WRANGLER_LOG_PATH="$work/wrangler.log" \
  node "$verifier_path" "$candidate" > "$work/result.json"
cat "$work/result.json"
