import { getEnvValue } from '../env/rewire.mts'
import { errorMessage } from '../errors/message.mts'

export type CacheAccessMode = 'none' | 'read' | 'write' | 'write-only'
export type CacheOperation = 'restore' | 'save'

export interface CacheModeDecision {
  allowed: boolean
  mode: CacheAccessMode | undefined
}

const CACHE_ACCESS_MODES = new Set<CacheAccessMode>([
  'none',
  'read',
  'write',
  'write-only',
])

export const CACHE_SAVE_SKIPPED = -1

export function resolveCacheMode(operation: CacheOperation): CacheModeDecision {
  const value = getEnvValue('ACTIONS_CACHE_MODE')
  if (value === undefined || value === '') {
    return { allowed: true, mode: undefined }
  }
  if (!CACHE_ACCESS_MODES.has(value as CacheAccessMode)) {
    throw new Error(
      `Invalid GitHub Actions cache mode.\n` +
        `Where: ACTIONS_CACHE_MODE.\n` +
        `Saw: ${JSON.stringify(value)}; wanted read, write, write-only, or none.\n` +
        `Fix: remove ACTIONS_CACHE_MODE to preserve the runner default, or set one supported mode.`,
    )
  }
  const mode = value as CacheAccessMode
  return {
    allowed:
      operation === 'restore'
        ? mode === 'read' || mode === 'write'
        : mode === 'write' || mode === 'write-only',
    mode,
  }
}

export function cacheModeSkipReason(
  operation: CacheOperation,
): string | undefined {
  try {
    const decision = resolveCacheMode(operation)
    if (decision.allowed) {
      return undefined
    }
    const capability = operation === 'restore' ? 'reads' : 'writes'
    return `cache mode '${decision.mode}' denies ${capability}`
  } catch (e) {
    return errorMessage(e)
  }
}
