# AVRONE-I2 Firecracker guest image contract

This guest runs one bounded research task per microVM. It has no virtio network
interface. Its only communication devices are the task vsock channel and the
host broker vsock channel.

## Guest worker

Install `avrone-i2-vsock-worker` at
`/usr/local/sbin/avrone-i2-vsock-worker` and enable the supplied systemd unit.
The service:
- binds an AF_VSOCK listener on guest port 52 for the task envelope;
- runs the task orchestration loop inside the guest, with a maximum of eight
  model/tool turns;
- requests model completions and web tools only through guest-to-host AF_VSOCK
  CID 2, port 53;
- accepts only `model.chat`, `web.search` and `web.scrape` broker operations;
- emits a small task acknowledgement, never model-authored evidence records.

The host broker owns model provider credentials and host-side network access.
It provides only a fixed model route and the two allowlisted read-only web tools.
Successful page text is captured by the host broker directly from
`web.scrape`; final model prose cannot enter the evidence manifest.

## Image manifest

The exact guest kernel `.config` used to build `vmlinux` is a required input
to the image preparation script. It must contain both
`CONFIG_VSOCKETS=y` and `CONFIG_VIRTIO_VSOCKETS=y`. The host independently
requires `/dev/vhost-vsock` (host `CONFIG_VHOST_VSOCK`) and `/dev/kvm`.

Build the image manifest with:

```bash
sudo scripts/build-firecracker-guest-image.sh rootfs.ext4 vmlinux 1.14.0 guest-kernel.config
```


A root-owned manifest file, pinned separately by the host, must use this shape:

```json
{
  "schema": "avrone-i2.firecracker-guest-image/v1",
  "firecracker_version": "PINNED_RELEASE",
  "firecracker_static_build": true,
  "architecture": "x64",
  "guest_vsock_support": true,
  "guest_kernel_config_sha256": "64_HEX_SHA256",
  "kernel_sha256": "64_HEX_SHA256",
  "rootfs_sha256": "64_HEX_SHA256",
  "guest_worker": {
    "path": "/usr/local/sbin/avrone-i2-vsock-worker",
    "sha256": "64_HEX_SHA256",
    "statically_pinned": true
  }
}
```

The manifest records `guest_vsock_support: true` and the SHA-256 of the
exact guest kernel `.config`. The manifest must be pinned using
`AVRONE_I2_FIRECRACKER_MANIFEST_SHA256`.
The whole rootfs digest binds the guest worker to the approved image. Do not
use a mutable `latest` image or unpinned kernel/rootfs.

The rootfs should contain a dedicated unprivileged `avrone` account, Python 3,
systemd, the worker script and the enabled unit. Keep the base image immutable;
the executor makes a private per-task copy of the rootfs. No SSH, inbound IP
network, package manager or credentials are required at runtime.

## Host boundary

Firecracker's own jailer, KVM and seccomp are required. Host CID 2 port 53 is
implemented as a per-task Unix socket whose path is derived from the Firecracker
vsock UDS path. There is no TAP interface or guest network NIC. The host broker
accepts only the fixed broker operation set and re-checks each URL and redirect
through the existing network guard.

This image contract does not by itself certify a host. The executor refuses to
run unless the configured binaries, kernel, rootfs and manifest hashes match,
the Firecracker and jailer release versions match, `/dev/kvm` and
`/dev/vhost-vsock` are accessible, cgroup-v2 child controllers are enabled,
the supervisor is root, and a dedicated subordinate UID/GID pool is configured.
