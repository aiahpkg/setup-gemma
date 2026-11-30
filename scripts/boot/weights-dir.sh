#!/usr/bin/env bash
# Select a fresh directory for a single hosted boot. Leave room for the server or VM.
set -euo pipefail
size=$(sed -n '5p' scripts/smolmaxxing/gemma.pin)
base=$1
reserve_mib=$2
if (( $(df -B1 --output=avail /dev/shm | tail -1) >= size &&
      $(awk '/^MemAvailable:/ {print $2}' /proc/meminfo) * 1024 >= size + reserve_mib * 1048576 )); then
  base=/dev/shm
fi
dir=$(mktemp -d "$base/aiah-weights.XXXXXXXX")
if [[ ${3:-direct} == metal && $base == /dev/shm ]]; then
  # Keep the huge-page policy local to this job's weights. Leave headroom
  # for the model tail, guest ELF and metadata on the same filesystem.
  options="huge=always,size=$((size + 64 * 1048576)),mode=0700,uid=$(id -u),gid=$(id -g),nodev,nosuid,noexec"
  if ! sudo -n mount -t tmpfs -o "$options" tmpfs "$dir"; then
    echo 'Using ordinary shared memory for Gemma weights.' >&2
  fi
fi
printf '%s\n' "$dir"
