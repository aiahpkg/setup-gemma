import { accessSync, constants, existsSync, realpathSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'

export interface TrustedExecutableResult {
  binPath: string | undefined
  env: NodeJS.ProcessEnv
  searchPath: string
  trusted: boolean
  unsafeEntries: string[]
}

export function resolveTrustedExecutable(
  command: string,
  options?: {
    env?: NodeJS.ProcessEnv | undefined
    untrustedRoot?: string | undefined
  },
): TrustedExecutableResult {
  const opts = { __proto__: null, ...options }
  const env = opts.env ?? process.env
  const pathKey = findPathKey(env)
  const rawPath = (pathKey ? env[pathKey] : undefined) ?? ''
  const root = resolveRealPath(opts.untrustedRoot ?? process.cwd())
  const { trustedEntries, unsafeEntries } = classifyPathEntries(rawPath, root)
  const { binPath, poisoned } = findTrustedExecutable(
    command,
    trustedEntries,
    root,
    env,
  )
  const searchPath = trustedEntries
    .filter(entry => !poisoned.has(entry))
    .join(path.delimiter)
  const sanitizedEnv = replacePath(env, pathKey, searchPath)

  return {
    binPath,
    env: sanitizedEnv,
    searchPath,
    trusted: binPath !== undefined,
    unsafeEntries: [...unsafeEntries, ...poisoned],
  }
}

function classifyPathEntries(
  rawPath: string,
  root: string | undefined,
): { trustedEntries: string[]; unsafeEntries: string[] } {
  const trustedEntries: string[] = []
  const unsafeEntries: string[] = []
  for (const rawEntry of rawPath.split(path.delimiter)) {
    const entry = stripQuotes(rawEntry)
    if (!entry || entry === '.' || !path.isAbsolute(entry)) {
      unsafeEntries.push(rawEntry)
      continue
    }
    const realEntry = resolveRealPath(entry)
    if (isUnsafeEntry(entry, realEntry, root)) {
      unsafeEntries.push(rawEntry)
      continue
    }
    trustedEntries.push(entry)
  }
  return { trustedEntries, unsafeEntries }
}

function isUnsafeEntry(
  entry: string,
  realEntry: string | undefined,
  root: string | undefined,
): boolean {
  return (
    !realEntry ||
    isWithinRoot(realEntry, root) ||
    isShadowBin(entry) ||
    isShadowBin(realEntry)
  )
}

function findTrustedExecutable(
  command: string,
  entries: readonly string[],
  root: string | undefined,
  env: NodeJS.ProcessEnv,
): { binPath: string | undefined; poisoned: Set<string> } {
  const poisoned = new Set<string>()
  for (const entry of entries) {
    const hit = executableInDirectory(command, entry, env)
    if (!hit) {
      continue
    }
    const realHit = resolveRealPath(hit)
    if (!realHit) {
      continue
    }
    if (isWithinRoot(realHit, root)) {
      poisoned.add(entry)
      continue
    }
    return { binPath: hit, poisoned }
  }
  return { binPath: undefined, poisoned }
}

function replacePath(
  env: NodeJS.ProcessEnv,
  pathKey: string | undefined,
  searchPath: string,
): NodeJS.ProcessEnv {
  const sanitizedEnv = { __proto__: null, ...env } as NodeJS.ProcessEnv
  for (const key of Object.keys(sanitizedEnv)) {
    if (key.toLowerCase() === 'path') {
      delete sanitizedEnv[key]
    }
  }
  sanitizedEnv[pathKey ?? 'PATH'] = searchPath
  return sanitizedEnv
}

function findPathKey(env: NodeJS.ProcessEnv): string | undefined {
  if (env.PATH !== undefined) {
    return 'PATH'
  }
  return Object.keys(env).find(key => key.toLowerCase() === 'path')
}

function stripQuotes(entry: string): string {
  return entry.startsWith('"') && entry.endsWith('"')
    ? entry.slice(1, -1)
    : entry
}

function resolveRealPath(candidate: string): string | undefined {
  try {
    return realpathSync(candidate)
  } catch {
    return undefined
  }
}

function isWithinRoot(candidate: string, root: string | undefined): boolean {
  if (!root) {
    return false
  }
  const relative = path.relative(root, candidate)
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  )
}

function isShadowBin(directory: string): boolean {
  return directory.replaceAll('\\', '/').includes('node_modules/.bin')
}

function executableInDirectory(
  command: string,
  directory: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const candidates =
    process.platform === 'win32' && path.extname(command) === ''
      ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
          .split(';')
          .map(extension => `${command}${extension}`)
      : [command]
  for (const candidate of candidates) {
    const target = path.join(directory, candidate)
    try {
      if (process.platform === 'win32') {
        if (existsSync(target)) {
          return target
        }
      } else {
        accessSync(target, constants.X_OK)
        return target
      }
    } catch {
      continue
    }
  }
  return undefined
}
