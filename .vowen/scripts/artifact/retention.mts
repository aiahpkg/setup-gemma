import { getEnvValue } from '../env/rewire.mts'

export interface ArtifactExpirationOptions {
  readonly retentionDays?: number | undefined
}

export function isValidArtifactRetentionDays(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= 400
  )
}

export function getArtifactExpiration(
  options?: ArtifactExpirationOptions | undefined,
): string | undefined {
  const opts = { __proto__: null, ...options }
  const { retentionDays } = opts
  if (retentionDays === undefined) {
    return undefined
  }
  if (!isValidArtifactRetentionDays(retentionDays)) {
    throw new RangeError(
      'Invalid artifact retention. Where: CreateArtifact request. Saw a value outside 1 through 400 whole days; wanted a supported retention period. Fix: provide a positive whole number of days.',
    )
  }
  const maximum = Number(getEnvValue('GITHUB_RETENTION_DAYS'))
  const days = isValidArtifactRetentionDays(maximum)
    ? Math.min(retentionDays, maximum)
    : retentionDays
  return new Date(Date.now() + days * 86_400_000).toISOString()
}
