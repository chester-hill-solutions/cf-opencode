#!/bin/sh
# Container/PaaS profile (#475): synthetic offline fixture only.
# Starts as root solely to prepare the mounted volume, then execs the packaged
# binary as unprivileged uid/gid 10001 as PID 1 (no shell, no arguments).
set -eu
umask 077

APP_UID=10001
APP_GID=10001
DATA_ROOT=/data
INSTALL_ROOT="$DATA_ROOT/aboiteau"
STATE_DIR="$INSTALL_ROOT/state"
BUNDLE=/opt/aboiteau-bundle
BIN="$BUNDLE/bin/aboiteau"
PROFILE="$STATE_DIR/fixture-binding.json"

if [ ! -d "$BUNDLE" ] || [ ! -x "$BIN" ]; then
  echo '{"ok":false,"error":"missing packaged fixture bundle"}' >&2
  exit 1
fi

# Railway mounts the persistent volume at /data. Keep its root private and owned
# by the service uid; all release and state files are created by the installer
# as that uid with 0700 directories and 0600 files.
mkdir -p "$DATA_ROOT"
chown "$APP_UID:$APP_GID" "$DATA_ROOT"
chmod 0700 "$DATA_ROOT"

run_as_app() {
  setpriv --reuid="$APP_UID" --regid="$APP_GID" --clear-groups -- "$@"
}

# Verify and install (or confirm the existing release) on the persistent volume.
run_as_app "$BIN" install "$INSTALL_ROOT" "$BUNDLE"

if [ -L "$PROFILE" ]; then
  echo '{"ok":false,"error":"refusing linked fixture profile"}' >&2
  exit 1
fi
if [ ! -e "$PROFILE" ]; then
  token() {
    head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n'
  }
  developer=$(token)
  reader=$(token)
  if [ "$developer" = "$reader" ] || [ -z "$developer" ] || [ -z "$reader" ]; then
    echo '{"ok":false,"error":"failed to generate ephemeral synthetic tokens"}' >&2
    exit 1
  fi
  tmp="$STATE_DIR/.fixture-binding.json.tmp-$$"
  printf '{"developerToken":"%s","readerToken":"%s"}' "$developer" "$reader" > "$tmp"
  unset developer reader
  chown "$APP_UID:$APP_GID" "$tmp"
  chmod 0600 "$tmp"
  mv "$tmp" "$PROFILE"
fi
chown "$APP_UID:$APP_GID" "$PROFILE"
chmod 0600 "$PROFILE"

export STATE_DIRECTORY="$STATE_DIR"
export ABOITEAU_FIXTURE_BINDING=1
exec setpriv --reuid="$APP_UID" --regid="$APP_GID" --clear-groups -- "$INSTALL_ROOT/current/bin/aboiteau"
