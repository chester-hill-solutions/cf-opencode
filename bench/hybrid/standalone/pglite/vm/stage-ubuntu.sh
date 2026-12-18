#!/bin/bash
# Stage the pinned Debian 13 cloud kernel and device-mapper userlands for the
# abrupt-reset fixture on an Ubuntu 24.04 x86_64 runner. Host QEMU, BusyBox,
# cpio and e2fsprogs come from the runner's bounded apt packages; only the
# kernel and device-mapper .debs below are fetched and verified against fixed
# SHA-256 digests.
set -euo pipefail

sys=${1:?supply the sysroot directory to create}
[[ "$(uname -sm)" == "Linux x86_64" ]] || { echo "Expected Linux x86_64" >&2; exit 1; }
[[ ! -e "$sys" ]] || { echo "Sysroot already exists" >&2; exit 1; }

kernel_url='https://deb.debian.org/debian/pool/main/l/linux-signed-amd64/linux-image-6.12.117+deb13-cloud-amd64_6.12.117-1_amd64.deb'
kernel_sha='e9893e5295d0549b8852611f12a4b8b5f6cc4b8128dcc2086b9847793b904ab7'
dmsetup_url='https://deb.debian.org/debian/pool/main/l/lvm2/dmsetup_1.02.205-2_amd64.deb'
dmsetup_sha='4771f7ab0a907a8e5d02a6358ff016ae7cb49124906bada02fa882e141b615a0'
devmapper_url='https://deb.debian.org/debian/pool/main/l/lvm2/libdevmapper1.02.1_1.02.205-2_amd64.deb'
devmapper_sha='e924e0df8823987f271b7d3a375dc2f8adcd76db66f09d0273043c885edb0af0'
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT

fetch() {
  local name=$1 url=$2 sha=$3
  curl -fL --retry 3 --retry-delay 2 --max-time 120 -o "$tmp/$name" "$url"
  printf '%s  %s\n' "$sha" "$tmp/$name" | sha256sum -c -
}

fetch kernel.deb "$kernel_url" "$kernel_sha"
fetch dmsetup.deb "$dmsetup_url" "$dmsetup_sha"
fetch libdevmapper.deb "$devmapper_url" "$devmapper_sha"

mkdir -p "$sys/usr/bin" "$sys/usr/sbin" "$sys/usr/lib/x86_64-linux-gnu" \
  "$sys/usr/share/seabios" "$sys/etc" "$sys/boot"
dpkg-deb -x "$tmp/kernel.deb" "$sys"
dpkg-deb -x "$tmp/dmsetup.deb" "$sys"
dpkg-deb -x "$tmp/libdevmapper.deb" "$sys"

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
for module in block/virtio_blk md/dm-mod md/dm-flakey; do
  matches=("$sys"/usr/lib/modules/*/kernel/drivers/"$module".ko.xz)
  [[ ${#matches[@]} -eq 1 && -f "${matches[0]}" ]] || { echo "Expected the $module module" >&2; exit 1; }
done
for helper in /usr/sbin/dmsetup /usr/lib/x86_64-linux-gnu/libdevmapper.so.1.02.1; do
  [[ -f "$sys$helper" ]] || { echo "Missing staged Debian helper: $helper" >&2; exit 1; }
done
