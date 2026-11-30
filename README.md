# 🐦‍🔥 aiahpkg/setup-gemma

Third-party GitHub Action to download, SHA-256-verify, and serve **Gemma 4 E2B** locally on Linux x64 CI runners — with zero API keys.

Powered by [`aiahpkg/aiah`](https://github.com/aiahpkg/aiah).

## Pinning & Immutability

Pin this action by **full 40-character commit SHA** (with the explicit semver release in a trailing comment). We intentionally do **not** publish floating major/minor tags (`@v1`, `@v1.0`) — every release is an explicit semver tag (`vX.Y.Z`) locked with GitHub immutable releases and tag protection rules.

Find the exact commit SHA for each release on the [Releases](https://github.com/aiahpkg/setup-gemma/releases) page.

## Runtimes

- **`metal`** — Boots Aiah's bare-metal 64-bit x86-64 Gemma 4 E2B unikernel directly on `/dev/kvm` via Aiah's native `aiah-kvm` VMM (with QEMU fallback), 1–4 vCPUs, AVX-512 VNNI / AVX2+F16C, `prefill_batch = 64`, 2 MiB hugepage GGUF mapping, and persistent prefix checkpointing.
- **`llama-server`** *(default)* — Runs Aiah's prebaked Hyperion smolmaxxing `llama-server` container (~24% lower cold peak RAM: `2.96 GiB`, verified 32 MiB parallel range downloads).

## Usage

### Bare-metal KVM (`runtime: metal`)

```yaml
- id: gemma
  uses: aiahpkg/setup-gemma@<commit-sha> # v1.0.0
  with:
    runtime: metal
    serve: 'true'
    context: '32768'

- run: |
    curl -fsS "${{ steps.gemma.outputs.endpoint }}/models"
```

### Smolmaxxing `llama-server` (`runtime: llama-server`)

```yaml
- id: gemma
  uses: aiahpkg/setup-gemma@<commit-sha> # v1.0.0
  with:
    serve: 'true'

- run: |
    OPENAI_BASE_URL="${{ steps.gemma.outputs.endpoint }}" \
    OPENAI_API_KEY=local \
      npx @aiah/node summarize --input README.md
```

### Download verified GGUF only

```yaml
- id: gemma
  uses: aiahpkg/setup-gemma@<commit-sha> # v1.0.0

- run: ls -lh "${{ steps.gemma.outputs.model }}"
```

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `runtime` | `llama-server` | Local inference runtime: `llama-server` or `metal`. |
| `serve` | `false` | Start a job-scoped OpenAI-compatible loopback server shared by subsequent steps. |
| `context` | `4096` | Context window in tokens for the job-scoped server. |
| `warmup` | `true` | Run `llama-server`'s synthetic warmup pass before serving. |
| `image` | *(pinned)* | Override the pinned GHCR runtime image digest. |
| `token` | — | Optional GHCR read token if using a private runtime image. |
| `cache` | `false` | Restore/save the GGUF via Actions cache (disabled on hosted runners by default to protect cache quotas). |

## Outputs

| Output | Description |
| --- | --- |
| `endpoint` | Local OpenAI-compatible base URL (`http://127.0.0.1:<port>/v1`) when `serve: 'true'`. |
| `model` | Absolute path to the SHA-256-verified Gemma 4 E2B GGUF on the runner. |

## Cleanup

A `post` step automatically stops the job-scoped `metal` server or Docker container, persists updated metal prefix checkpoints, and removes temporary model files on job teardown.

## License

MIT
