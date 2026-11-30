/**
 * Error cause helpers based on pony-cause's public behavior. Node's native
 * `Error` already accepts `{ cause }`; these helpers make cause traversal and
 * reporting consistent for Vowen scripts.
 */

export function errorWithCause(message: string, cause: unknown): Error {
  return new Error(message, { cause })
}

export function getErrorCause(error: unknown): Error | undefined {
  if (!(error instanceof Error) || !('cause' in error)) {
    return undefined
  }
  const cause: unknown = error.cause
  if (typeof cause === 'function') {
    try {
      const result: unknown = cause()
      return result instanceof Error ? result : undefined
    } catch {
      return undefined
    }
  }
  return cause instanceof Error ? cause : undefined
}

export function findCauseByReference<T extends Error>(
  error: unknown,
  reference: new (...args: never[]) => T,
): T | undefined {
  const seen = new Set<Error>()
  let current = error
  while (current instanceof Error && !seen.has(current)) {
    if (current instanceof reference) {
      return current
    }
    seen.add(current)
    current = getErrorCause(current)
  }
  return undefined
}

export function messageWithCauses(error: Error): string {
  const visit = (
    current: Error,
    seen: Set<Error>,
    skipMessage: boolean,
  ): string => {
    const message = skipMessage ? '' : current.message || ''
    if (seen.has(current)) {
      return `${message}: ...`
    }
    seen.add(current)
    const cause = getErrorCause(current)
    if (!cause) {
      return message
    }
    const skipCauseMessage = typeof current.cause === 'function'
    return `${message}${skipCauseMessage ? '' : ': '}${visit(cause, seen, skipCauseMessage)}`
  }
  return visit(error, new Set())
}

export function stackWithCauses(error: Error): string {
  const stacks: string[] = []
  const seen = new Set<Error>()
  let current: Error | undefined = error
  while (current && !seen.has(current)) {
    seen.add(current)
    stacks.push(current.stack ?? '')
    current = getErrorCause(current)
  }
  if (current) {
    stacks.push('causes have become circular...')
  }
  return stacks.filter(Boolean).join('\ncaused by: ')
}
