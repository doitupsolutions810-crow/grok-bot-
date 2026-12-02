#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 4 || $# -gt 5 ]]; then
  echo "Usage: sudo $0 <rootfs.ext4> <kernel-image> <firecracker-version> <kernel.config> [output-manifest.json]" >&2
  exit 2
fi
ROOTFS="$(realpath "$1")"
KERNEL="$(realpath "$2")"
VERSION="$3"
KERNEL_CONFIG="$(realpath "$4")"
OUT="${5:-avrone-i2-firecracker-guest-manifest.json}"
WORKER="$(cd "$(dirname "$0")/.." && pwd)/guest/firecracker/avrone-i2-vsock-worker.py"
UNIT="$(cd "$(dirname "$0")/.." && pwd)/guest/firecracker/avrone-i2-vsock-worker.service"
MOUNT="$(mktemp -d /run/avrone-i2-guest.XXXXXX)"
cleanup() {
  mountpoint -q "$MOUNT" && umount "$MOUNT" || true
  rmdir "$MOUNT" 2>/dev/null || true
}
trap cleanup EXIT

[[ $EUID -eq 0 ]] || { echo "Run this image preparation step as root." >&2; exit 1; }
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Version must be an exact semantic version." >&2; exit 1; }
[[ -f "$ROOTFS" && -f "$KERNEL" && -f "$KERNEL_CONFIG" && -f "$WORKER" && -f "$UNIT" ]] || { echo "Guest artifacts missing." >&2; exit 1; }
grep -qx "CONFIG_VSOCKETS=y" "$KERNEL_CONFIG" || { echo "Guest kernel must enable CONFIG_VSOCKETS=y." >&2; exit 1; }
grep -qx "CONFIG_VIRTIO_VSOCKETS=y" "$KERNEL_CONFIG" || { echo "Guest kernel must enable CONFIG_VIRTIO_VSOCKETS=y." >&2; exit 1; }

mount -o loop,rw "$ROOTFS" "$MOUNT"
[[ -x "$MOUNT/usr/lib/systemd/systemd" || -x "$MOUNT/lib/systemd/systemd" ]] || {
  echo "Rootfs must already contain systemd; start from a pinned, verified guest base image." >&2
  exit 1
}
[[ -x "$MOUNT/usr/bin/python3" || -x "$MOUNT/bin/python3" ]] || {
  echo "Rootfs must already contain Python 3; install it while building the base guest image." >&2
  exit 1
}

install -d -o root -g root -m 0755 "$MOUNT/usr/local/sbin" "$MOUNT/etc/systemd/system"
install -o root -g root -m 0755 "$WORKER" "$MOUNT/usr/local/sbin/avrone-i2-vsock-worker"
install -o root -g root -m 0644 "$UNIT" "$MOUNT/etc/systemd/system/avrone-i2-vsock-worker.service"

if ! grep -q '^avrone:' "$MOUNT/etc/passwd"; then
  chroot "$MOUNT" useradd --system --home-dir /nonexistent --shell /usr/sbin/nologin avrone
fi
chroot "$MOUNT" systemctl enable avrone-i2-vsock-worker.service
sync
umount "$MOUNT"
rmdir "$MOUNT"
trap - EXIT

ARCH="$(uname -m)"
case "$ARCH" in
  x86_64) ARCH="x64" ;;
  aarch64) ARCH="arm64" ;;
  *) echo "Unsupported Firecracker guest architecture: $ARCH" >&2; exit 1 ;;
esac
KERNEL_SHA="$(sha256sum "$KERNEL" | awk '{print $1}')"
ROOTFS_SHA="$(sha256sum "$ROOTFS" | awk '{print $1}')"
WORKER_SHA="$(sha256sum "$WORKER" | awk '{print $1}')"
KERNEL_CONFIG_SHA="$(sha256sum "$KERNEL_CONFIG" | awk '{print $1}')"

cat > "$OUT" <<JSON
{
  "schema": "avrone-i2.firecracker-guest-image/v1",
  "firecracker_version": "$VERSION",
  "firecracker_static_build": true,
  "architecture": "$ARCH",
  "kernel_sha256": "$KERNEL_SHA",
  "rootfs_sha256": "$ROOTFS_SHA",
  "guest_vsock_support": true,
  "guest_kernel_config_sha256": "$KERNEL_CONFIG_SHA",
  "guest_worker": {
    "path": "/usr/local/sbin/avrone-i2-vsock-worker",
    "sha256": "$WORKER_SHA",
    "statically_pinned": true
  }
}
JSON
chmod 0600 "$OUT"
echo "Guest image prepared. Pin the SHA-256 of $OUT in AVRONE_I2_FIRECRACKER_MANIFEST_SHA256."
echo "Kernel SHA-256: $KERNEL_SHA"
echo "Rootfs SHA-256: $ROOTFS_SHA"
echo "Worker SHA-256: $WORKER_SHA"
echo "Guest kernel config SHA-256: $KERNEL_CONFIG_SHA"
