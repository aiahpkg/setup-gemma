import * as asyncHooks from 'node:async_hooks'
import { envAsBoolean } from './boolean.mts'

type EnvironmentOverrides = Record<string, string | undefined>

let isolatedOverridesStorage:
  | asyncHooks.AsyncLocalStorage<Map<string, string | undefined>>
  | undefined

const persistentOverrides = envAsBoolean(process.env.VITEST)
  ? new Map<string, string | undefined>()
  : undefined

export function clearEnv(key: string): void {
  persistentOverrides?.delete(key)
}

export function getAsyncHooks(): typeof asyncHooks {
  return asyncHooks
}

export function getEnvValue(key: string): string | undefined {
  const isolated = getIsolatedOverrides()
  if (isolated?.has(key)) {
    return isolated.get(key)
  }
  if (persistentOverrides?.has(key)) {
    return persistentOverrides.get(key)
  }
  return safeProcessEnv()?.[key]
}

export function getIsolatedOverrides():
  | Map<string, string | undefined>
  | undefined {
  return getIsolatedOverridesStorage().getStore()
}

export function getIsolatedOverridesStorage(): asyncHooks.AsyncLocalStorage<
  Map<string, string | undefined>
> {
  isolatedOverridesStorage ??= new asyncHooks.AsyncLocalStorage()
  return isolatedOverridesStorage
}

export function hasOverride(key: string): boolean {
  return !!(getIsolatedOverrides()?.has(key) || persistentOverrides?.has(key))
}

export function isInEnv(key: string): boolean {
  const isolated = getIsolatedOverrides()
  if (isolated?.has(key)) {
    return true
  }
  if (persistentOverrides?.has(key)) {
    return true
  }
  const env = safeProcessEnv()
  return env ? Object.prototype.hasOwnProperty.call(env, key) : false
}

export function resetEnv(): void {
  persistentOverrides?.clear()
}

export function safeProcessEnv(): NodeJS.ProcessEnv | undefined {
  return typeof process !== 'undefined' && process ? process.env : undefined
}

export function setEnv(key: string, value: string | undefined): void {
  persistentOverrides?.set(key, value)
}

export async function withEnv<T>(
  overrides: EnvironmentOverrides,
  fn: () => T | Promise<T>,
): Promise<T> {
  return await getIsolatedOverridesStorage().run(
    new Map(Object.entries(overrides)),
    fn,
  )
}

export function withEnvSync<T>(
  overrides: EnvironmentOverrides,
  fn: () => T,
): T {
  return getIsolatedOverridesStorage().run(
    new Map(Object.entries(overrides)),
    fn,
  )
}
