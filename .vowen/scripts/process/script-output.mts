import process from 'node:process'
import type { StdioOptions } from 'node:child_process'

interface ScriptLogger {
  log(message: string): void
  error(message: string): void
}

const logger: ScriptLogger = {
  log(message) {
    process.stdout.write(`${message}\n`)
  },
  error(message) {
    process.stderr.write(`${message}\n`)
  },
}

export function getScriptArgs(
  options: { argv?: readonly string[] | undefined } = {},
): string[] {
  const argv = options.argv ?? process.argv.slice(2)
  return argv.filter(arg => arg !== '--json')
}

export function getScriptLogger(
  options: { argv?: readonly string[] | undefined } = {},
): ScriptLogger {
  const argv = options.argv ?? process.argv.slice(2)
  return argv.includes('--json')
    ? {
        log: message => process.stderr.write(`${message}\n`),
        error: message => process.stderr.write(`${message}\n`),
      }
    : logger
}

export function scriptStdio(
  stdio: StdioOptions,
  options: { argv?: readonly string[] | undefined } = {},
): StdioOptions {
  const argv = options.argv ?? process.argv.slice(2)
  if (!argv.includes('--json')) {
    return stdio
  }
  if (stdio === 'inherit') {
    return ['inherit', 2, 'inherit']
  }
  if (
    Array.isArray(stdio) &&
    (stdio[1] === 'inherit' || stdio[1] === 1 || stdio[1] === process.stdout)
  ) {
    return stdio.map((stream, index) => (index === 1 ? 2 : stream))
  }
  return stdio
}

export function writeScriptStderr(
  ...args: Parameters<typeof process.stderr.write>
): boolean {
  const stream = process.stderr
  return stream.write(...args)
}

export function writeScriptStdout(
  ...args: Parameters<typeof process.stdout.write>
): boolean {
  const stream = process.argv.includes('--json')
    ? process.stderr
    : process.stdout
  return stream.write(...args)
}
