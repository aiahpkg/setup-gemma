import { isNativeError } from 'node:util/types'

export const isError: (value: unknown) => value is Error = isNativeError

export function isErrnoException(
  value: unknown,
): value is NodeJS.ErrnoException {
  if (!isNativeError(value)) {
    return false
  }
  const code = (value as NodeJS.ErrnoException).code
  if (typeof code !== 'string' || code.length === 0) {
    return false
  }
  const first = code.charCodeAt(0)
  return first >= 65 && first <= 90
}
