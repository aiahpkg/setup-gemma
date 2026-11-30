import {
  spawn as nodeSpawn,
  spawnSync as nodeSpawnSync,
} from 'node:child_process'
import type {
  ChildProcess,
  SpawnOptions,
  SpawnSyncOptions,
} from 'node:child_process'
import path from 'node:path'
import process from 'node:process'

import { resolveTrustedExecutable } from './executable-path.mts'

export interface ChildResult {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
  readonly stdout: string | Buffer
  readonly stderr: string | Buffer
  readonly process: ChildProcess
}

export interface ChildPromise extends Promise<ChildResult> {
  readonly process: ChildProcess
}

export function isSpawnError(value: unknown): value is Error & {
  code?: number | string
  errno?: number | string
  syscall?: string
  stdout?: string | Buffer
  stderr?: string | Buffer
} {
  if (!(value instanceof Error)) {
    return false
  }
  const error = value as Error & Record<string, unknown>
  return (
    (Object.hasOwn(error, 'code') && error.code !== undefined) ||
    (Object.hasOwn(error, 'errno') && error.errno !== undefined) ||
    (Object.hasOwn(error, 'syscall') && typeof error.syscall === 'string')
  )
}

export function spawn(
  command: string,
  args: readonly string[] = [],
  options: SpawnOptions & {
    throws?: boolean
    stdioString?: boolean
    timeout?: number
  } = {},
): ChildPromise {
  const {
    throws = true,
    stdioString = true,
    timeout,
    ...spawnOptions
  } = options
  const child = nodeSpawn(command, [...args], spawnOptions)
  const stdout: Buffer[] = []
  const stderr: Buffer[] = []
  if (child.stdout) {
    child.stdout.on('data', chunk => stdout.push(Buffer.from(chunk)))
  }
  if (child.stderr) {
    child.stderr.on('data', chunk => stderr.push(Buffer.from(chunk)))
  }
  let timer: NodeJS.Timeout | undefined
  const result = new Promise<ChildResult>((resolve, reject) => {
    child.once('error', reject)
    if (timeout !== undefined) {
      timer = setTimeout(() => child.kill('SIGTERM'), timeout)
    }
    child.once('close', (code, signal) => {
      if (timer) {
        clearTimeout(timer)
      }
      const output = (chunks: Buffer[]) => {
        const buffer = Buffer.concat(chunks)
        return stdioString ? buffer.toString('utf8') : buffer
      }
      const value = {
        code,
        signal,
        stdout: output(stdout),
        stderr: output(stderr),
        process: child,
      }
      if (throws && code !== 0) {
        reject(Object.assign(new Error(`Command failed: ${command}`), value))
      } else {
        resolve(value)
      }
    })
  }) as ChildPromise
  Object.defineProperty(result, 'process', { value: child })
  return result
}

export function spawnSync(
  command: string,
  args: readonly string[] = [],
  options: SpawnSyncOptions & { stdioString?: boolean } = {},
) {
  const { stdioString = true, ...spawnOptions } = options
  const encoding = Object.hasOwn(options, 'stdioString')
    ? stdioString
      ? 'utf8'
      : undefined
    : (options.encoding ?? 'utf8')
  return nodeSpawnSync(command, [...args], {
    ...spawnOptions,
    encoding,
  })
}

export function spawnSyncSanitized(
  command: string,
  args: readonly string[] = [],
  options: SpawnSyncOptions & { stdioString?: boolean } = {},
) {
  if (isPathCommand(command)) {
    return spawnSync(command, args, options)
  }
  const env = options.env ?? process.env
  const resolved = resolveTrustedExecutable(command, {
    env,
    untrustedRoot: options.cwd ? String(options.cwd) : process.cwd(),
  })
  const { stdioString = true, ...spawnOptions } = options
  const encoding = Object.hasOwn(options, 'stdioString')
    ? stdioString
      ? 'utf8'
      : undefined
    : (options.encoding ?? 'utf8')
  return nodeSpawnSync(resolved.binPath ?? command, [...args], {
    ...spawnOptions,
    env: resolved.env,
    encoding,
  })
}

export function isPathCommand(command: string): boolean {
  return (
    path.isAbsolute(command) || command.includes('/') || command.includes('\\')
  )
}
