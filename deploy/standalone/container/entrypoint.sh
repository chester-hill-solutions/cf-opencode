#!/bin/sh
# Container/PaaS profile (#475): synthetic offline fixture only.
# Starts as root solely to validate the read-only image bundle and make the
# mounted volume root private; the packaged installer and ephemeral profile
# helper run as unprivileged uid/gid 10001, then the product is exec'd as PID 1.
set -eu
umask 077

APP_UID=10001
APP_GID=10001
DATA_ROOT=/data
INSTALL_ROOT="$DATA_ROOT/aboiteau"
STATE_DIR="$INSTALL_ROOT/state"
BUNDLE=/opt/aboiteau-bundle
BIN="$BUNDLE/bin/aboiteau"
BUN=/usr/local/bin/bun
PROFILE_HELPER=/opt/aboiteau-container/ensure-profile.ts

fail() {
  printf '{"ok":false,"error":"%s"}\n' "$1" >&2
  exit 1
}

run_as_app() {
  setpriv --reuid="$APP_UID" --regid="$APP_GID" --clear-groups -- "$@"
}

# The image bundle is root-owned and read-only to the service uid. Verify
# ownership, link type and exact modes before executing or installing from it.
validate_bundle() {
  [ -d "$BUNDLE" ] || fail "missing packaged fixture bundle"
  [ ! -L "$BUNDLE" ] || fail "unsafe packaged fixture bundle"
  [ -f "$BIN" ] && [ ! -L "$BIN" ] && [ -x "$BIN" ] || fail "missing packaged fixture executable"
  [ "$(stat -c '%u:%g:%a' "$BUNDLE")" = "0:0:755" ] || fail "untrusted packaged fixture bundle"
  [ "$(stat -c '%u:%g:%a' "$BIN")" = "0:0:755" ] || fail "untrusted packaged fixture executable"
  bad=$(find "$BUNDLE" \( -type l -o ! -user 0 -o ! -group 0 \) -print -quit)
  [ -z "$bad" ] || fail "untrusted packaged fixture entry"
  bad=$(find "$BUNDLE" ! -type d ! -type f -print -quit)
  [ -z "$bad" ] || fail "untrusted packaged fixture entry"
  bad=$(find "$BUNDLE" -type d ! -perm 0755 -print -quit)
  [ -z "$bad" ] || fail "untrusted packaged fixture directory mode"
  bad=$(find "$BUNDLE" -type f ! -path "$BIN" ! -perm 0644 -print -quit)
  [ -z "$bad" ] || fail "untrusted packaged fixture file mode"
}

validate_bundle
[ -x "$BUN" ] || fail "missing container runtime"
[ -f "$PROFILE_HELPER" ] && [ ! -L "$PROFILE_HELPER" ] || fail "missing fixture profile helper"

# Railway mounts the persistent volume at /data. The volume root is a real
# directory (never followed through a link); only this top-level directory is
# prepared as root. Nothing beneath it is chowned or chmodded as root.
if [ -L "$DATA_ROOT" ]; then
  fail "unsafe data root"
fi
if [ ! -e "$DATA_ROOT" ]; then
  mkdir -m 0700 "$DATA_ROOT"
fi
if [ ! -d "$DATA_ROOT" ]; then
  fail "unsafe data root"
fi
chown "$APP_UID:$APP_GID" "$DATA_ROOT"
chmod 0700 "$DATA_ROOT"

# Verify and install (or confirm the existing release) on the persistent volume.
run_as_app "$BIN" install "$INSTALL_ROOT" "$BUNDLE"

# Root only verifies the app-owned state directory; it never repairs, chowns or
# chmods links or files inside it. A tampered tree fails closed here or in the
# product's own owner-only checks.
if [ ! -d "$STATE_DIR" ] || [ -L "$STATE_DIR" ]; then
  fail "unsafe state directory"
fi
if [ "$(stat -c '%u:%g:%a' "$STATE_DIR")" != "$APP_UID:$APP_GID:700" ]; then
  fail "unsafe state directory"
fi

# Generate or validate the ephemeral synthetic fixture profile as the service
# uid using O_EXCL|O_NOFOLLOW (no root write or predictable temp path inside
# app-writable state). The product still validates the profile on startup.
run_as_app env HOME=/tmp "$BUN" --no-env-file --no-install "$PROFILE_HELPER" "$STATE_DIR"

export STATE_DIRECTORY="$STATE_DIR"
export ABOITEAU_FIXTURE_BINDING=1
exec setpriv --reuid="$APP_UID" --regid="$APP_GID" --clear-groups -- "$INSTALL_ROOT/current/bin/aboiteau"
