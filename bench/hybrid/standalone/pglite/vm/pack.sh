#!/bin/bash
# Called only by boot.py or transfer.py in its newly allocated temporary directory.
set -euo pipefail
set -C
[[ "$PWD" == /tmp/port456-vm-* && ! -e root && ! -e initramfs ]]
src=$(dirname "$(realpath "$0")")
sys=${1:?supply the extracted Debian package root}
bun=$(realpath "$(command -v bun)")
mkdir -p root/{bin,dev,sys,proc,data,tmp,run,etc,work/node_modules/@electric-sql}
cp "$sys/usr/bin/busybox" root/bin/
ln -s busybox root/bin/sh
cp "$bun" root/bin/bun
# Only trusted Bun binaries. Preserve the dynamic loader and absolute library paths.
mapfile -t libs < <(ldd "$bun" | awk '$1 ~ /^\// { print $1 } $3 ~ /^\// { print $3 }')
libs+=(/lib/x86_64-linux-gnu/libgcc_s.so.1 /lib/x86_64-linux-gnu/libstdc++.so.6)
cp -L --parents "${libs[@]}" root/
xz -dc "$sys"/usr/lib/modules/*/kernel/drivers/block/virtio_blk.ko.xz >root/virtio_blk.ko
if [[ "${2:-}" != transfer ]]; then
  cp "$src/guest.ts" root/work/
fi
if [[ "${2:-}" == all || "${2:-}" == pg-default || "${2:-}" == pg-fsync || "${2:-}" == pg-syncfs ]]; then
  cp -RL "$src/../node_modules/@electric-sql/pglite" root/work/node_modules/@electric-sql/
fi
if [[ "${2:-}" == journal-dir || "${2:-}" == ledger-barrier || "${2:-}" == journal-owner || "${2:-}" == transfer ]]; then
  dest=root/bench/hybrid/standalone/pglite
  mkdir -p "$dest"/{vm,journal} root/scripts
  cp "$src/journal.ts" "$dest/vm/"
  cp "$src/../journal/authority.ts" "$dest/journal/"
  cp "$src/../../../../../scripts/standalone-workspace-ledger.ts" root/scripts/
fi
if [[ "${2:-}" == ledger-faults ]]; then
  dest=root/bench/hybrid/standalone/pglite
  mkdir -p "$dest"/vm root/scripts
  cp "$src/faults.ts" "$dest/vm/"
  cp "$src/../../../../../scripts/standalone-workspace-ledger.ts" root/scripts/
fi
if [[ "${2:-}" == journal-owner || "${2:-}" == transfer ]]; then
  cp "$src/../journal/controller.ts" "$dest/journal/"
  # The controller invokes util-linux by absolute path, not the BusyBox applet.
  cp --parents /usr/bin/flock root/
  mapfile -t flock_libs < <(ldd /usr/bin/flock | awk '$1 ~ /^\// { print $1 } $3 ~ /^\// { print $3 }')
  cp -L --parents "${flock_libs[@]}" root/
fi
if [[ "${2:-}" == transfer ]]; then
  mkdir "$dest/restore" root/src
  cp "$src/transfer.ts" "$dest/vm/"
  cp "$src/../restore/"{envelope,receiver,restore}.ts "$dest/restore/"
  cp "$src/../../../../../src/archive-crypto.ts" root/src/
fi
install -m 0755 "$src/init" root/init
touch root/port456-guest
cd root
find . -print0 | "$sys/usr/bin/cpio" --quiet --null -o --format=newc --owner=0:0 > ../initramfs
