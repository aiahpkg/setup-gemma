export function envAsBoolean(
  value: unknown,
  options?: { defaultValue?: boolean; trim?: boolean },
): boolean {
  const { defaultValue = false, trim = true } = options ?? {}
  if (typeof value === 'string') {
    const candidate = trim ? value.trim() : value
    if (!candidate) {
      return !!defaultValue
    }
    const lower = candidate.toLowerCase()
    return lower === '1' || lower === 'true' || lower === 'yes'
  }
  if (value === null || value === undefined) {
    return !!defaultValue
  }
  return !!value
}
