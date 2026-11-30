import { messageWithCauses } from './cause.mts'

export {
  errorWithCause,
  findCauseByReference,
  getErrorCause,
  messageWithCauses,
  stackWithCauses,
} from './cause.mts'

export function errorMessage(value: unknown): string {
  if (value instanceof Error) {
    return messageWithCauses(value) || 'Unknown error'
  }
  if (value === null || value === undefined) {
    return 'Unknown error'
  }
  const message = String(value)
  return message === '' || message === '[object Object]'
    ? 'Unknown error'
    : message
}
