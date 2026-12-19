#!/bin/bash
# Called only by boot.py or transfer.py in its newly allocated temporary directory.
set -euo pipefail
set -C
[[ "$PWD" == /tmp/port456-vm-* && ! -e root && ! -e initramfs ]]
src=$(dirname "$(realpath "$0")")
sys=${1:?supply the extracted Debian package root}
bun=$(realpath "$(command -v bun)")
case "$(uname -m)" in
  x86_64) multiarch=x86_64-linux-gnu; kernel_arch=amd64 ;;
  aarch64|arm64) multiarch=aarch64-linux-gnu; kernel_arch=arm64 ;;
  *) echo "Unsupported host architecture: $(uname -m)" >&2; exit 1 ;;
esac
kernels=("$sys"/boot/vmlinuz-*)
[[ ${#kernels[@]} -eq 1 && -f "${kernels[0]}" ]] || { echo "Expected one staged kernel" >&2; exit 1; }
[[ "$(basename "${kernels[0]}")" == *"$kernel_arch"* ]] || {
  echo "Staged kernel does not match host architecture" >&2; exit 1; }
mkdir -p root/{bin,dev,sys,proc,data,tmp,run,etc,work/node_modules/@electric-sql}
cp "$sys/usr/bin/busybox" root/bin/
ln -s busybox root/bin/sh
cp "$bun" root/bin/bun
# Only trusted Bun binaries. Preserve the dynamic loader and absolute library paths.
mapfile -t libs < <(ldd "$bun" | awk '$1 ~ /^\// { print $1 } $3 ~ /^\// { print $3 }')
for lib in "/lib/$multiarch/libgcc_s.so.1" "/lib/$multiarch/libstdc++.so.6"; do
  [[ -e "$lib" ]] || { echo "Missing host library: $lib" >&2; exit 1; }
  libs+=("$lib")
done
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
  cp "$src/../../../../../scripts/standalone-workspace-ledger.ts" "$src/../../../../../scripts/standalone-ledger-owner.ts" "$src/../../../../../scripts/standalone-ledger-schema.ts" "$src/../../../../../scripts/standalone-ledger-migration.ts" "$src/../../../../../scripts/standalone-state-lock.ts" root/scripts/
fi
if [[ "${2:-}" == ledger-faults ]]; then
  dest=root/bench/hybrid/standalone/pglite
  mkdir -p "$dest"/vm root/scripts
  cp "$src/faults.ts" "$dest/vm/"
  cp "$src/../../../../../scripts/standalone-workspace-ledger.ts" "$src/../../../../../scripts/standalone-ledger-owner.ts" "$src/../../../../../scripts/standalone-ledger-schema.ts" "$src/../../../../../scripts/standalone-ledger-migration.ts" "$src/../../../../../scripts/standalone-state-lock.ts" root/scripts/
fi
if [[ "${2:-}" == ledger-eio ]]; then
  dest=root/bench/hybrid/standalone/pglite
  mkdir -p "$dest"/vm root/scripts root/usr/sbin "root/usr/lib/$multiarch"
  cp "$src/eio.ts" "$dest/vm/"
  cp "$src/../../../../../scripts/standalone-workspace-ledger.ts" "$src/../../../../../scripts/standalone-ledger-owner.ts" "$src/../../../../../scripts/standalone-ledger-schema.ts" "$src/../../../../../scripts/standalone-ledger-migration.ts" "$src/../../../../../scripts/standalone-state-lock.ts" root/scripts/
  xz -dc "$sys"/usr/lib/modules/*/kernel/drivers/md/dm-mod.ko.xz >root/dm-mod.ko
  xz -dc "$sys"/usr/lib/modules/*/kernel/drivers/md/dm-flakey.ko.xz >root/dm-flakey.ko
  # Pinned Debian dmsetup (extracted by stage-ubuntu.sh) plus its ldd dependencies.
  cp "$sys/usr/sbin/dmsetup" root/usr/sbin/dmsetup
  cp -L "$sys/usr/lib/$multiarch/libdevmapper.so.1.02.1" "root/usr/lib/$multiarch/libdevmapper.so.1.02.1"
  ldd_output=$(LD_LIBRARY_PATH="$sys/usr/lib/$multiarch" ldd "$sys/usr/sbin/dmsetup")
  if grep -Fq 'not found' <<<"$ldd_output"; then
    echo "Unresolved dmsetup dependency:" >&2
    grep -F 'not found' <<<"$ldd_output" >&2 || true
    exit 1
  fi
  prefix="${sys%/}/"
  mapfile -t dmsetup_libs < <(awk -v prefix="$prefix" '$1 ~ /^\// { print $1 } $3 ~ /^\// && index($3, prefix) != 1 { print $3 }' <<<"$ldd_output")
  cp -L --parents "${dmsetup_libs[@]}" root/
fi
if [[ "${2:-}" == journal-owner || "${2:-}" == transfer ]]; then
  cp "$src/../journal/controller.ts" "$dest/journal/"
fi
if [[ "${2:-}" == journal-dir || "${2:-}" == ledger-barrier || "${2:-}" == journal-owner || "${2:-}" == transfer || "${2:-}" == ledger-faults || "${2:-}" == ledger-eio ]]; then
  # The production ledger and controller invoke util-linux flock by absolute
  # path, not the BusyBox applet. Staging it keeps Linux on the descriptor
  # flock path instead of a PID-token file that abrupt reset can truncate.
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
