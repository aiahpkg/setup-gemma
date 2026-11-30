# Sourced by the hosted boot workflow. Both boot paths fetch digest-pinned layers.
ghcr_connect() {
  local repo=${1#ghcr.io/}
  repo=${repo%@*}
  registry="https://ghcr.io/v2/$repo"
  auth=$(curl --retry 2 -fsS -u "$GITHUB_ACTOR:$TOKEN" "https://ghcr.io/token?scope=repository:$repo:pull" | jq -er .token)
}

ghcr_extract_layer() {
  local layer=$1 archive
  [[ $layer =~ ^sha256:[0-9a-f]{64}$ ]] || return 1
  archive=$(mktemp)
  (
    set -e
    trap 'rm -f "$archive"' EXIT
    curl --retry 2 -fsSL -H "Authorization: Bearer $auth" "$registry/blobs/$layer" -o "$archive" || exit 1
    echo "${layer#sha256:}  $archive" | sha256sum -c - || exit 1
    tar -xf "$archive"
  )
}
