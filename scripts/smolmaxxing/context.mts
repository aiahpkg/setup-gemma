import { isMainModule } from '../../src/is-main-module.mts'

// gemma4.context_length in the GGUF revision recorded in gemma.pin.
export const GEMMA_CONTEXT_LIMIT = 131_072
export const FOCUSED_REVIEW_TARGET_MS = 3 * 60 * 1000
// Aiah's llama backend currently ends each request after 120 seconds. Keep
// the context within that stricter per-request limit while preserving the
// three-minute review target as the outer budget.
export const REVIEW_REQUEST_TIMEOUT_MS = 120_000
// 20 input tokens/s is a conservative estimate from the 64K and 130K
// cold-prefill runs on the two-core CI runner (2026-11-22).
export const CI_PREFILL_TOKENS_PER_SECOND = 20
export const DEFAULT_FOCUSED_REVIEW_CONTEXT = Math.floor(
  (Math.min(FOCUSED_REVIEW_TARGET_MS, REVIEW_REQUEST_TIMEOUT_MS) / 1000) *
    CI_PREFILL_TOKENS_PER_SECOND,
)
const DEFAULT_ACTION_CONTEXT = 4096

export function gemmaContextTokens(
  value: string | undefined,
  fallback: number,
  setting: string,
): number {
  const text = value || String(fallback)
  const tokens = Number(text)
  if (!/^[1-9]\d*$/.test(text) || tokens > GEMMA_CONTEXT_LIMIT) {
    throw new Error(
      `${setting} must be between 1 and ${GEMMA_CONTEXT_LIMIT} tokens.`,
    )
  }
  return tokens
}

if (isMainModule(import.meta.url)) {
  console.log(
    gemmaContextTokens(process.argv[2], DEFAULT_ACTION_CONTEXT, 'context'),
  )
}
