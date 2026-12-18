#!/bin/bash
# Stage the pinned Debian 13 cloud kernel for the abrupt-reset fixture on an
# Ubuntu 24.04 x86_64 runner. Host QEMU, BusyBox, cpio and e2fsprogs come from
# the runner's bounded apt packages; only the 35 MB kernel package is fetched
# and verified against its fixed SHA-256.
set -euo pipefail

sys=${1:?supply the sysroot directory to create}
[[ "$(uname -sm)" == "Linux x86_64" ]] || { echo "Expected Linux x86_64" >&2; exit 1; }
[[ ! -e "$sys" ]] || { echo "Sysroot already exists" >&2; exit 1; }

url='https://deb.debian.org/debian/pool/main/l/linux-signed-amd64/linux-image-6.12.117+deb13-cloud-amd64_6.12.117-1_amd64.deb'
sha256='e9893e5295d0549b8852611f12a4b8b5f6cc4b8128dcc2086b9847793b904ab7'
deb=$(mktemp)
trap 'rm -f -- "$deb"' EXIT
curl -fL --retry 3 --retry-delay 2 --max-time 120 -o "$deb" "$url"
printf '%s  %s\n' "$sha256" "$deb" | sha256sum -c -

mkdir -p "$sys/usr/bin" "$sys/usr/sbin" "$sys/usr/lib/x86_64-linux-gnu" \
  "$sys/usr/share/seabios" "$sys/etc" "$sys/boot"
dpkg-deb -x "$deb" "$sys"

for path in /usr/bin/qemu-system-x86_64 /usr/bin/busybox /usr/bin/cpio \
  /usr/sbin/mkfs.ext4 /etc/mke2fs.conf /usr/share/seabios/bios-256k.bin /usr/share/qemu; do
  [[ -e "$path" ]] || { echo "Missing host package file: $path" >&2; exit 1; }
done
ln -s /usr/bin/qemu-system-x86_64 "$sys/usr/bin/qemu-system-x86_64"
ln -s /usr/bin/busybox "$sys/usr/bin/busybox"
ln -s /usr/bin/cpio "$sys/usr/bin/cpio"
ln -s /usr/sbin/mkfs.ext4 "$sys/usr/sbin/mkfs.ext4"
ln -s /etc/mke2fs.conf "$sys/etc/mke2fs.conf"
ln -s /usr/share/seabios/bios-256k.bin "$sys/usr/share/seabios/bios-256k.bin"
ln -s /usr/share/qemu "$sys/usr/share/qemu"

kernels=("$sys"/boot/vmlinuz-*)
[[ ${#kernels[@]} -eq 1 && -f "${kernels[0]}" ]] || { echo "Expected one staged kernel" >&2; exit 1; }
modules=("$sys"/usr/lib/modules/*/kernel/drivers/block/virtio_blk.ko.xz)
[[ ${#modules[@]} -eq 1 && -f "${modules[0]}" ]] || { echo "Expected the virtio_blk module" >&2; exit 1; }
