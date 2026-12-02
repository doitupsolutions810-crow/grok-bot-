#!/usr/bin/env bash
set -euo pipefail

if [[ $# -gt 3 ]]; then
  echo "Usage: sudo $0 [parent-cgroup] [uid-base] [gid-base]" >&2
  exit 2
fi

PARENT="${1:-avrone-i2}"
UID_BASE="${2:-100000}"
GID_BASE="${3:-100000}"
POOL_SIZE=4096
CGROUP_ROOT=/sys/fs/cgroup

[[ $EUID -eq 0 ]] || { echo "Run this host preparation step as root." >&2; exit 1; }
[[ "$(uname -s)" == "Linux" ]] || { echo "Firecracker requires Linux." >&2; exit 1; }
[[ "$PARENT" =~ ^[A-Za-z0-9_.-]{1,64}$ ]] || { echo "Parent cgroup must be one safe path component." >&2; exit 1; }
[[ "$UID_BASE" =~ ^[0-9]+$ && "$GID_BASE" =~ ^[0-9]+$ ]] || { echo "UID/GID bases must be integers." >&2; exit 1; }
UID_LAST=$((UID_BASE + POOL_SIZE - 1))
GID_LAST=$((GID_BASE + POOL_SIZE - 1))
PARENT_PATH="$CGROUP_ROOT/$PARENT"
(( UID_BASE >= 100000 && GID_BASE >= 100000 && UID_LAST <= 2000000000 && GID_LAST <= 2000000000 )) || {
  echo "Reserve 4096 subordinate IDs from bases >=100000 and <=2000000000." >&2
  exit 1
}
[[ -c /dev/kvm && -r /dev/kvm && -w /dev/kvm ]] || {
  echo "/dev/kvm must be an accessible character device." >&2
  exit 1
}
[[ -c /dev/vhost-vsock && -r /dev/vhost-vsock && -w /dev/vhost-vsock ]] || {
  echo "/dev/vhost-vsock is required (load the host vhost_vsock module / CONFIG_VHOST_VSOCK)." >&2
  exit 1
}
[[ -f "$CGROUP_ROOT/cgroup.controllers" && -f "$CGROUP_ROOT/cgroup.subtree_control" ]] || {
  echo "A unified cgroup-v2 hierarchy is required." >&2
  exit 1
}

for pair in "passwd:$UID_BASE:$UID_LAST" "group:$GID_BASE:$GID_LAST"; do
  IFS=: read -r kind low high <<<"$pair"
  if getent "$kind" | awk -F: -v low="$low" -v high="$high" '$3 >= low && $3 <= high { found=1 } END { exit !found }'; then
    echo "Reserved $kind ID range $low-$high contains an existing account." >&2
    exit 1
  fi
done

for pair in "/etc/subuid:$UID_BASE:$UID_LAST" "/etc/subgid:$GID_BASE:$GID_LAST"; do
  IFS=: read -r database low high <<<"$pair"
  if [[ -r "$database" ]] && awk -F: -v low="$low" -v high="$high" \
      '($2 + 0 <= high && $2 + $3 - 1 >= low) { overlap=1 } END { exit !overlap }' "$database"; then
    echo "Reserved ID range $low-$high overlaps an allocation in $database." >&2
    exit 1
  fi
done

for pair in "uid:$UID_BASE:$UID_LAST" "gid:$GID_BASE:$GID_LAST"; do
  IFS=: read -r kind low high <<<"$pair"
  if ps -e -o "$kind=" | awk -v low="$low" -v high="$high" '$1 >= low && $1 <= high { found=1 } END { exit !found }'; then
    echo "Reserved $kind ID range $low-$high is already in use by a running process." >&2
    exit 1
  fi
done

required=(cpu memory pids)
available="$(cat "$CGROUP_ROOT/cgroup.controllers")"
for controller in "${required[@]}"; do
  grep -qw "$controller" <<<"$available" || {
    echo "Required cgroup-v2 controller unavailable: $controller" >&2
    exit 1
  }
done

enable_missing() {
  local control_file="$1"
  local enabled missing=()
  enabled="$(cat "$control_file")"
  for controller in "${required[@]}"; do
    grep -qw "$controller" <<<"$enabled" || missing+=("+$controller")
  done
  if (("${#missing[@]}" > 0)); then
    printf '%s' "${missing[*]}" > "$control_file"
  fi
}

enable_missing "$CGROUP_ROOT/cgroup.subtree_control"
mkdir -p "$PARENT_PATH"
chown root:root "$PARENT_PATH"
chmod 0755 "$PARENT_PATH"
[[ -z "$(cat "$PARENT_PATH/cgroup.procs")" ]] || {
  echo "Parent cgroup must be empty before enabling child controllers." >&2
  exit 1
}
parent_available="$(cat "$PARENT_PATH/cgroup.controllers")"
for controller in "${required[@]}"; do
  grep -qw "$controller" <<<"$parent_available" || {
    echo "Controller $controller is not delegated into $PARENT_PATH." >&2
    exit 1
  }
done
enable_missing "$PARENT_PATH/cgroup.subtree_control"

echo "Firecracker host prerequisites prepared."
echo "KVM: /dev/kvm"
echo "cgroup-v2 parent: $PARENT_PATH"
echo "controllers: ${required[*]}"
echo "dedicated identity pool: UID $UID_BASE-$UID_LAST / GID $GID_BASE-$GID_LAST"
echo "Set AVRONE_I2_FIRECRACKER_PARENT_CGROUP=$PARENT"
echo "Set AVRONE_I2_FIRECRACKER_UID=$UID_BASE and AVRONE_I2_FIRECRACKER_GID=$GID_BASE"
echo "This script does not install Firecracker, change container privileges, or enable the AVRONE service."
