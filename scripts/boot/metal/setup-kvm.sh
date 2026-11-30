#!/usr/bin/env bash
# Compile the native /dev/kvm VMM and/or configure /dev/kvm udev permissions.
# Usage:
#   setup-kvm.sh <out-bin>               # compile aiah-kvm and configure udev
#   setup-kvm.sh --compile-only <out-bin>
#   setup-kvm.sh --udev-only
set -euo pipefail

root=$(cd "$(dirname "$0")/../../.." && pwd)
mode="all"
out=""

case "${1:-}" in
  --compile-only)
    mode="compile"
    out="${2:?missing output path}"
    ;;
  --udev-only)
    mode="udev"
    ;;
  "")
    echo "Usage: $0 [--compile-only <out> | --udev-only | <out>]" >&2
    exit 1
    ;;
  *)
    out="$1"
    ;;
esac

if [[ $mode == all || $mode == compile ]]; then
  gcc -O2 -Wall -Wextra -pthread "$root/scripts/boot/metal/aiah-kvm.c" -o "$out"
  chmod 0755 "$out"
fi

if [[ $mode == all || $mode == udev ]]; then
  sudo install -d /run/udev/rules.d
  echo 'KERNEL=="kvm", GROUP="kvm", MODE="0660"' | sudo tee /run/udev/rules.d/99-aiah-kvm.rules >/dev/null
  sudo udevadm control --reload-rules
  sudo udevadm trigger --name-match=kvm --action=change
  sudo udevadm settle
fi
