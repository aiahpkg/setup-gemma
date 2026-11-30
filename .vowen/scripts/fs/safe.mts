import {
  lstatSync,
  mkdirSync,
  realpathSync,
  rmSync,
  type MakeDirectoryOptions,
  type PathLike,
} from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

export interface SafeDeleteOptions {
  allowedDirs?: readonly string[] | undefined
  cwd?: string | undefined
  maxRetries?: number | undefined
  recursive?: boolean | undefined
  retryDelay?: number | undefined
  signal?: AbortSignal | undefined
}

export interface SafeMkdirOptions {
  recursive?: boolean | undefined
  mode?: MakeDirectoryOptions['mode'] | undefined
}

function deletionTarget(
  input: PathLike,
  options: SafeDeleteOptions = {},
): string {
  const inputPath =
    typeof input === 'string'
      ? input
      : Buffer.isBuffer(input)
        ? input.toString()
        : fileURLToPath(input)
  const target = path.resolve(options.cwd ?? process.cwd(), inputPath)
  const allowedDirs = options.allowedDirs ?? []
  if (allowedDirs.some(root => path.resolve(root) === target)) {
    throw new Error('Refusing to delete an allowed Vowen root')
  }
  const roots = [options.cwd ?? process.cwd(), os.tmpdir(), ...allowedDirs]
  for (const root of roots) {
    let rootReal: string
    try {
      rootReal = realpathSync(root)
    } catch {
      continue
    }
    const rootResolved = path.resolve(root)
    const relative = path.relative(rootResolved, target)
    const realRelative = path.relative(rootReal, target)
    const descendant = isDescendant(relative) || isDescendant(realRelative)
    if (!descendant) {
      continue
    }
    let current = rootReal
    const parts = (relative.startsWith('..') ? realRelative : relative)
      .split(path.sep)
      .filter(Boolean)
    for (const part of parts) {
      current = nextDeletePath(current, part)
    }
    return current
  }
  throw new Error('Refusing to delete outside an allowed Vowen temporary root')
}

function isDescendant(relative: string): boolean {
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  )
}

function nextDeletePath(current: string, part: string): string {
  const next = path.join(current, part)
  try {
    if (lstatSync(next).isSymbolicLink()) {
      throw new Error('Refusing to delete through a symbolic link')
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error
    }
  }
  return next
}

export async function safeDelete(
  target: PathLike | readonly PathLike[],
  options?: SafeDeleteOptions,
): Promise<void> {
  const targets = (Array.isArray(target) ? target : [target]).map(item =>
    deletionTarget(item, options),
  )
  for (const item of targets) {
    await rm(item, {
      force: true,
      maxRetries: options?.maxRetries ?? 3,
      recursive: options?.recursive ?? true,
      retryDelay: options?.retryDelay ?? 200,
      signal: options?.signal,
    })
  }
}

export function safeDeleteSync(
  target: PathLike | readonly PathLike[],
  options?: SafeDeleteOptions,
): void {
  const targets = (Array.isArray(target) ? target : [target]).map(item =>
    deletionTarget(item, options),
  )
  for (const item of targets) {
    rmSync(item, {
      force: true,
      maxRetries: options?.maxRetries ?? 3,
      recursive: options?.recursive ?? true,
      retryDelay: options?.retryDelay ?? 200,
    })
  }
}

export async function safeMkdir(
  target: PathLike,
  options?: SafeMkdirOptions,
): Promise<void> {
  try {
    await mkdir(target, { recursive: true, ...options })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw error
    }
  }
}

export function safeMkdirSync(
  target: PathLike,
  options?: SafeMkdirOptions,
): void {
  try {
    mkdirSync(target, { recursive: true, ...options })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw error
    }
  }
}
