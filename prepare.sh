#!/usr/bin/env bash
set -euo pipefail
pin="$AIAH_ROOT/scripts/smolmaxxing/gemma.pin"
{ read -r repo; read -r revision; read -r filename; read -r digest; } < "$pin"
cached="${AIAH_MODEL_CACHE_DIR:-$HOME/.cache/aiah/models}/$digest.gguf"
key="aiah-gguf-v1-$digest"
cache() {
  "$AIAH_NODE" "$AIAH_ROOT/.vowen/scripts/cache/$1.mts" --key "$key" --path "$cached"
}
if [[ ${1:-} == save ]]; then
  if [[ -n ${STATE_metal_pid:-} ]]; then
    kill -- -"$STATE_metal_pid" >/dev/null 2>&1 || kill "$STATE_metal_pid" >/dev/null 2>&1 || true
    # Include timings and token counts for diagnosing client deadlines.
    grep -E '^metal-generation |^Error: Gemma guest failed: (SIG[A-Z]+|[0-9]+)$|^aiah-kvm:|^KVM_|^(open|mmap|fstat|read|ioctl) ' "$RUNNER_TEMP/aiah-metal.log" | tail -20 || true
  fi
  if [[ -n ${STATE_metal_prefix_cache:-} && -n ${STATE_metal_prefix_key:-} && -d ${STATE_metal_prefix_cache:-} ]]; then
    post_sig=$(find "$STATE_metal_prefix_cache" -type f -printf '%P %s %T@\n' 2>/dev/null | sort | sha256sum | awk '{print $1}')
    if [[ -n $post_sig && $post_sig != "${STATE_metal_prefix_sig:-}" ]]; then
      "$AIAH_NODE" "$AIAH_ROOT/.vowen/scripts/cache/save.mts" --key "$STATE_metal_prefix_key" --path "$STATE_metal_prefix_cache" || true
    fi
    rm -rf -- "$STATE_metal_prefix_cache"
  fi
  if [[ ${STATE_save:-} == true ]]; then cache save; fi
  if [[ -n ${STATE_job_model:-} ]]; then rm -f -- "$STATE_job_model"; fi
  if [[ -n ${STATE_metal_weights:-} && -d ${STATE_metal_weights:-} ]]; then
    if mountpoint -q "$STATE_metal_weights"; then sudo umount -l "$STATE_metal_weights" || true; fi
    rm -rf -- "$STATE_metal_weights"
  fi
  if [[ -n ${STATE_metal_bin:-} ]]; then rm -f -- "$STATE_metal_bin"; fi
  if [[ -n ${STATE_metal_kvm:-} ]]; then rm -f -- "$STATE_metal_kvm"; fi
  if [[ -n ${STATE_metal_docker_config:-} ]]; then rm -rf -- "$STATE_metal_docker_config"; fi
  if [[ -n ${STATE_container:-} ]]; then docker rm -f "$STATE_container" >/dev/null; fi
  if [[ -n ${STATE_job_model:-} && -z ${STATE_metal_weights:-} ]]; then
    rmdir -- "$(dirname "$STATE_job_model")"
  fi
  exit 0
fi

INPUT_IMAGE=${INPUT_IMAGE:-$(awk '$1 == "runtime" { print $2 }' "$AIAH_ROOT/scripts/smolmaxxing/images.pin")}
[[ ${INPUT_RUNTIME:-llama-server} == metal || $INPUT_IMAGE =~ ^ghcr\.io/[a-z0-9._/-]+@sha256:[0-9a-f]{64}$ ]]
if [[ ${INPUT_RUNTIME:-llama-server} != llama-server && ${INPUT_RUNTIME:-llama-server} != metal ]]; then
  echo 'runtime must be llama-server or metal.' >&2
  exit 1
fi
if [[ ${INPUT_CACHE:-false} == true ]]; then
  hosted_tier=''
  if [[ ${RUNNER_ENVIRONMENT:-} == github-hosted ]]; then
    hosted_tier='github-hosted (10 GB default Actions cache quota)'
  elif [[ -n ${DEPOT_RUNNER:-} || -n ${DEPOT_PROJECT_ID:-} || ${RUNNER_NAME:-} == depot-* || ${ACTIONS_CACHE_URL:-} == *depot.dev* || ${ACTIONS_RESULTS_URL:-} == *depot.dev* ]]; then
    hosted_tier='depot.dev (bounded hosted cache tier)'
  fi
  if [[ -n $hosted_tier && ${AIAH_ALLOW_HOSTED_GGUF_CACHE:-false} != true ]]; then
    echo "Refusing cache: true (aiah-gguf-v1, ~2.84 GB) on ${hosted_tier}: caching the full GGUF risks exhausting hosted cache quotas and is slower than direct ranged downloads. Use cache: false (default) or a self-hosted runner with AIAH_MODEL_CACHE_DIR (override with AIAH_ALLOW_HOSTED_GGUF_CACHE=true)." >&2
    exit 1
  fi
  if [[ -z ${ACTIONS_RUNTIME_TOKEN:-} || -z ${ACTIONS_RESULTS_URL:-} ]]; then
    echo 'Refusing cache: true (aiah-gguf-v1): GitHub Actions cache runtime credentials are unavailable on this runner or event.' >&2
    exit 1
  fi
  cache_parent=$(dirname "$cached")
  mkdir -p "$cache_parent"
  avail_kb=$(df -Pk "$cache_parent" | awk 'NR == 2 { print $4 }')
  if [[ -n ${avail_kb:-} ]] && (( avail_kb < 6291456 )); then
    echo "Refusing cache: true (aiah-gguf-v1): fewer than 6 GiB free on $cache_parent." >&2
    exit 1
  fi
fi
registry_auth_error='unauthorized|authentication required|denied|401 Unauthorized|403 Forbidden'
pull_image() (
  # A digest uniquely identifies the image, including its runtime layers.
  if docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$INPUT_IMAGE" 2>/dev/null | grep -Fx "$INPUT_IMAGE" >/dev/null; then
    exit 0
  fi
  if [[ -z ${INPUT_TOKEN:-} ]]; then
    timeout 180 docker pull "$INPUT_IMAGE"
    exit
  fi
  # Public images pull anonymously. Once the package is public, consumers can
  # remove the token input and packages: read permission from their workflows.
  config=$(mktemp -d)
  trap 'rm -rf -- "$config"' EXIT
  export DOCKER_CONFIG="$config"
  if timeout 180 docker pull "$INPUT_IMAGE" 2>"$config/pull.err"; then
    exit 0
  else
    status=$?
  fi
  if ! grep -Eiq "$registry_auth_error" "$config/pull.err"; then
    cat "$config/pull.err" >&2
    exit "$status"
  fi
  if ! printf '%s\n' "$INPUT_TOKEN" | docker login ghcr.io -u "$GITHUB_ACTOR" --password-stdin; then
    echo 'Registry authentication required. Docker login failed.' >&2
    exit 1
  fi
  timeout 180 docker pull "$INPUT_IMAGE"
)
if [[ ${INPUT_SERVE:-false} == true ]]; then
  # Hosted container trials reached the first valid reply fastest with 32 workers.
  export AIAH_DOWNLOAD_WORKERS=${AIAH_DOWNLOAD_WORKERS:-32}
  context=$("$AIAH_NODE" "$AIAH_ROOT/scripts/smolmaxxing/context.mts" "${INPUT_CONTEXT:-}")
fi
tmp=''
trap 'if [[ -n $tmp ]]; then rm -f -- "$tmp"; fi' EXIT
prepare_start_ms=$(date +%s%3N)
pull_pid=''
if [[ ${INPUT_RUNTIME:-llama-server} != metal ]]; then
  pull_image &
  pull_pid=$!
fi
mkdir -p "$(dirname "$cached")"
valid() { [[ -f $cached ]] && echo "$digest  $cached" | sha256sum --check --status; }
metal_dir=''
metal_kvm=''
metal_prefix_cache=''
kvm_build_pid=''
udev_pid=''
prefix_restore_pid=''
rt_restore_pid=''
if [[ ${AIAH_RESTORE_RUNTIME_DEPS:-false} == true && ! -d $AIAH_ROOT/node_modules/@sinclair/typebox ]]; then
  (
    cd "$AIAH_ROOT"
    rt_key="aiah-rt-v2-$(sha256sum pnpm-lock.yaml | awk '{print $1}')"
    rt_out=$(mktemp)
    GITHUB_OUTPUT="$rt_out" "$AIAH_NODE" .vowen/scripts/cache/restore.mts --key "$rt_key" --path node_modules || true
    rt_hit=$(awk -F= '$1 == "cache-hit" { print $2 }' "$rt_out" | tail -n 1)
    rm -f "$rt_out"
    if [[ "${rt_hit:-false}" != "true" ]]; then
      npm install --no-save --ignore-scripts --no-audit --no-fund \
        "$("$AIAH_NODE" -p "const p=require('./package.json').dependencies; '@sinclair/typebox@'+p['@sinclair/typebox']")" \
        "$("$AIAH_NODE" -p "const p=require('./package.json').dependencies; '@socketsecurity/lib@'+p['@socketsecurity/lib']")"
      "$AIAH_NODE" .vowen/scripts/cache/save.mts --key "$rt_key" --path node_modules || true
    fi
  ) &
  rt_restore_pid=$!
fi
if [[ ${INPUT_SERVE:-false} == true && ${INPUT_RUNTIME:-llama-server} == metal ]]; then
  metal_weights=$(cd "$AIAH_ROOT" && bash scripts/boot/weights-dir.sh "$RUNNER_TEMP" 2048 metal)
  echo "metal_weights=$metal_weights" >> "$GITHUB_STATE"
  metal_dir="$metal_weights/guest"
  metal_docker_config=$(mktemp -d "$RUNNER_TEMP/aiah-docker-config.XXXXXXXX")
  echo "metal_docker_config=$metal_docker_config" >> "$GITHUB_STATE"
  metal_bin_dir="$RUNNER_TEMP/aiah-metal-bin"
  bin_key="aiah-metal-bin-v1-$(sha256sum "$AIAH_ROOT/scripts/boot/metal/guest.pin" "$AIAH_ROOT/scripts/boot/metal/aiah-kvm.c" "$AIAH_ROOT/scripts/boot/metal/elf32-loader.h" "$AIAH_ROOT/scripts/boot/metal/fuzz-kvm-elf.c" | sha256sum | awk '{print $1}')"
  "$AIAH_NODE" "$AIAH_ROOT/.vowen/scripts/cache/restore.mts" --key "$bin_key" --path "$metal_bin_dir" || true
  mkdir -p "$metal_bin_dir"
  if [[ -x $metal_bin_dir/aiah-kvm ]]; then
    metal_kvm="$metal_bin_dir/aiah-kvm"
  elif command -v gcc >/dev/null && [[ -f $AIAH_ROOT/scripts/boot/metal/aiah-kvm.c ]]; then
    metal_kvm="$metal_bin_dir/aiah-kvm"
    bash "$AIAH_ROOT/scripts/boot/metal/setup-kvm.sh" --compile-only "$metal_kvm" &
    kvm_build_pid=$!
  elif ! command -v qemu-system-x86_64 >/dev/null; then
    (sudo apt-get update -qq && sudo apt-get install -y --no-install-recommends qemu-system-x86) &
    kvm_build_pid=$!
  fi
  bash "$AIAH_ROOT/scripts/boot/metal/setup-kvm.sh" --udev-only &
  udev_pid=$!
  metal_prefix_cache="${AIAH_METAL_PREFIX_CACHE_DIR:-$RUNNER_TEMP/aiah-metal-prefix-cache}"
  guest_pin_sha=$(sha256sum "$AIAH_ROOT/scripts/boot/metal/guest.pin" | awk '{print $1}')
  prefix_restore_key="metal-prefix-v2-${guest_pin_sha}-${context}-"
  prefix_key="${prefix_restore_key}${GITHUB_RUN_ID:-local}"
  {
    echo "metal_prefix_cache=$metal_prefix_cache"
    echo "metal_prefix_key=$prefix_key"
  } >> "$GITHUB_STATE"
  ("$AIAH_NODE" "$AIAH_ROOT/.vowen/scripts/cache/restore.mts" --key "$prefix_key" --restore-key "$prefix_restore_key" --path "$metal_prefix_cache" || true) &
  prefix_restore_pid=$!
fi
if [[ -n $metal_dir && ${INPUT_CACHE:-false} != true && ! -f $cached && -z ${AIAH_MODEL_CACHE_DIR:-} ]]; then
  # Fetch verifies the model ranges while downloading directly into the guest mount.
  AIAH_METAL_GUEST_CACHE_DIR="$metal_bin_dir" AIAH_GHCR_TOKEN="${INPUT_TOKEN:-}" DOCKER_CONFIG="$metal_docker_config" "$AIAH_NODE" "$AIAH_ROOT/scripts/boot/metal/gemma.mts" fetch "$metal_dir"
  cached="$metal_dir/model.gguf"
elif ! valid; then
  restored=false
  if [[ ${INPUT_CACHE:-false} == true ]]; then
    cache restore
    if valid; then restored=true; fi
  fi
  if [[ $restored == false ]]; then
    if [[ ${RUNNER_ENVIRONMENT:-} == github-hosted && ${RUNNER_OS:-} == Linux &&
          ${INPUT_CACHE:-false} != true &&
          -z ${AIAH_MODEL_CACHE_DIR:-} ]]; then
      weights=$(cd "$AIAH_ROOT" && bash scripts/boot/weights-dir.sh "$RUNNER_TEMP" 4096)
      cached="$weights/$digest.gguf"
      echo "job_model=$cached" >> "$GITHUB_STATE"
    fi
    tmp=$(mktemp "$(dirname "$cached")/.download.XXXXXXXX")
    python3 "$AIAH_ROOT/scripts/smolmaxxing/download-model.py" "$tmp" --group-ranges 4
    chmod 444 "$tmp"
    mv -f "$tmp" "$cached"
    tmp=''
    if [[ ${INPUT_CACHE:-false} == true ]]; then echo 'save=true' >> "$GITHUB_STATE"; fi
  fi
fi
if [[ -n $pull_pid ]]; then wait "$pull_pid"; fi
if [[ -n $rt_restore_pid ]]; then wait "$rt_restore_pid"; fi
echo "Gemma image and verified model prepared: $(( $(date +%s%3N) - prepare_start_ms )) ms"
echo "model=$cached" >> "$GITHUB_OUTPUT"
if [[ -n $metal_dir ]]; then
  if [[ -n $kvm_build_pid ]]; then wait "$kvm_build_pid"; fi
  if [[ -n $udev_pid ]]; then wait "$udev_pid"; fi
  if [[ -n $prefix_restore_pid ]]; then wait "$prefix_restore_pid" || true; fi
  if [[ -d $metal_prefix_cache ]]; then
    pre_sig=$(find "$metal_prefix_cache" -type f -printf '%P %s %T@\n' 2>/dev/null | sort | sha256sum | awk '{print $1}')
    echo "metal_prefix_sig=$pre_sig" >> "$GITHUB_STATE"
  fi
  if [[ ! -f $metal_dir/gemma.elf ]]; then
    DOCKER_CONFIG="$metal_docker_config" "$AIAH_NODE" "$AIAH_ROOT/scripts/boot/metal/gemma.mts" prepare "$metal_dir" "$cached"
  fi
  # The private weights filesystem is mounted noexec.
  metal_bin=$(mktemp "$RUNNER_TEMP/aiah-metal-tokenizer.XXXXXXXX")
  echo "metal_bin=$metal_bin" >> "$GITHUB_STATE"
  install -m 0755 "$metal_dir/aiah-metal-tokenizer" "$metal_bin"
  setsid sudo runuser -u "$USER" -g kvm -- env AIAH_REQUIRE_KVM=true AIAH_NODE="$AIAH_NODE" AIAH_METAL_KVM_BIN="$metal_kvm" AIAH_METAL_PREFIX_CACHE_DIR="$metal_prefix_cache" python3 "$AIAH_ROOT/scripts/boot/metal/serve.py" --guest-dir "$metal_dir" --port 0 --model "$cached" --tokenizer-bin "$metal_bin" --context "$context" >"$RUNNER_TEMP/aiah-metal.log" 2>&1 &
  metal_pid=$!
  echo "metal_pid=$metal_pid" >> "$GITHUB_STATE"
  for ((j=0; j<900; j++)); do
    if grep -q '^metal-ready ' "$RUNNER_TEMP/aiah-metal.log"; then
      metal_endpoint=$(awk '/^metal-ready / {print $2; exit}' "$RUNNER_TEMP/aiah-metal.log")
      if ! curl --fail --silent --show-error --max-time 2 "$metal_endpoint/health" >/dev/null; then
        echo 'Metal server announced readiness but failed its health check.' >&2
        exit 1
      fi
      echo "endpoint=$metal_endpoint/v1" >> "$GITHUB_OUTPUT"
      exit 0
    fi
    if ! kill -0 "$metal_pid" 2>/dev/null; then break; fi
    sleep 0.05
  done
  cat "$RUNNER_TEMP/aiah-metal.log" >&2
  exit 1
fi
if [[ ${INPUT_SERVE:-false} == true ]]; then
  warmup_args=()
  if [[ ${INPUT_WARMUP:-true} == false ]]; then warmup_args+=(--no-warmup); fi
  start_ms=$(date +%s%3N)
  id=$(docker run -d -p 127.0.0.1::8080 -v "$cached:/model.gguf:ro" "$INPUT_IMAGE" \
    --jinja --host 0.0.0.0 --port 8080 -m /model.gguf -t "$(nproc)" -c "$context" -np 1 --reasoning-budget 0 ${warmup_args[@]+"${warmup_args[@]}"} \
    --chat-template-kwargs '{"enable_thinking":false}')
  echo "container=$id" >> "$GITHUB_STATE"
  port=$(docker port "$id" 8080/tcp)
  endpoint="http://$port"
  for ((i=0; i<90; i++)); do
    if curl -fsS --max-time 1 "$endpoint/health" >/dev/null 2>&1; then
      echo "Gemma container start to healthy: $(( $(date +%s%3N) - start_ms )) ms"
      echo "Gemma total setup to healthy: $(( $(date +%s%3N) - prepare_start_ms )) ms"
      docker logs "$id" 2>&1 | grep -F 'model loaded' || true
      echo "endpoint=$endpoint/v1" >> "$GITHUB_OUTPUT"
      exit 0
    fi
    [[ $(docker inspect -f '{{.State.Running}}' "$id") == true ]] || break
    sleep 1
  done
  docker logs --tail 20 "$id" >&2
  exit 1
fi
