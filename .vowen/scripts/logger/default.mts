import { Logger } from './logger.mts'

let logger: Logger | undefined

export function getDefaultLogger(): Logger {
  return (logger ??= new Logger())
}
