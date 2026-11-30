/**
 * @file Vowen cache save CLI — the native port of the `actions/cache/save`
 *   step over the first-party cache-service client (./client.mts). Saves the
 *   given paths under one key. Idempotent on the reserve conflict: when the
 *   service reports the key already exists or another job holds the
 *   reservation (ReserveCacheError), that is a success with a note — the
 *   entry the caller wanted cached IS cached (or about to be) — mirroring
 *   how the upstream action treats an already-saved key as a no-op. Other
 *   service errors are warnings and do not fail the job; a cold install can
 *   proceed without a cache. Usage:
 *   node .vowen/scripts/cache/save.mts --path <path>... --key <key>
 */

import { getScriptArgs } from '../process/script-output.mts'

import { errorMessage } from '../errors/message.mts'

import { isMainModule } from '../process/is-main-module.mts'
import { runMain } from '../process/main/run.mts'
import {
  logCacheCliError,
  logCacheCliLine,
  parseCacheCliArgs,
} from './cache-cli.mts'
import {
  cacheModeSkipReason,
  RESERVE_CACHE_ERROR_NAME,
  restoreCache,
  saveCache,
} from './client.mts'

import type { ScriptMeta } from '../process/main/run.mts'
import type { ActionsCacheModule } from './cache-cli.mts'

export { RESERVE_CACHE_ERROR_NAME }

// The reserve conflict is matched by name (not instanceof) — the client
// raises a plain Error carrying the upstream error class's name.
export function isReserveConflict(thrown: unknown): boolean {
  return thrown instanceof Error && thrown.name === RESERVE_CACHE_ERROR_NAME
}

export interface CacheSaveDeps {
  loadModule?: (() => Promise<ActionsCacheModule>) | undefined
  log?: ((message: string) => void) | undefined
  logError?: ((message: string) => void) | undefined
}

/**
 * Run the save: parse argv, load the module, save. Returns the process exit
 * code. Dependencies are injectable so the unit suite drives it end-to-end
 * with a mocked cache service.
 */
export async function runCacheSave(
  argv: readonly string[],
  deps?: CacheSaveDeps | undefined,
): Promise<number> {
  const log = deps?.log ?? logCacheCliLine
  const logError = deps?.logError ?? logCacheCliError
  const { args, usageError } = parseCacheCliArgs(argv, {
    allowRestoreKeys: false,
    command: 'save',
  })
  if (!args) {
    logError(usageError ?? 'Unusable arguments.')
    return 1
  }
  const modeSkipReason = cacheModeSkipReason('save')
  if (modeSkipReason) {
    log(`Cache save skipped for key '${args.key}' — ${modeSkipReason}.`)
    return 0
  }
  try {
    const loadModule =
      deps?.loadModule ??
      (() => Promise.resolve<ActionsCacheModule>({ restoreCache, saveCache }))
    const cacheModule = await loadModule()
    await cacheModule.saveCache([...args.paths], args.key)
  } catch (e) {
    if (isReserveConflict(e)) {
      log(
        `Cache already exists for key: ${args.key} (another job saved or reserved it) — nothing to do.`,
      )
      return 0
    }
    // A cache failure never fails the job — the next run rebuilds cold,
    // matching the upstream action's warn-and-continue contract.
    log(`⚠️ cache save skipped for key '${args.key}' — ${errorMessage(e)}`)
    return 0
  }
  log(`Cache saved with key: ${args.key}`)
  return 0
}

const SCRIPT_META: ScriptMeta = {
  describe: 'saves the given paths to the GitHub Actions cache under one key',
  help: `Usage: node .vowen/scripts/cache/save.mts --path <path>... --key <key>

  --path <path>  a path to cache (repeatable; a value may be a newline-separated list)
  --key <key>    the cache key to save under`,
  json: 'result',
}

/* c8 ignore start - entrypoint guard; exercised via subprocess */
if (isMainModule(import.meta.url)) {
  runMain(() => runCacheSave(getScriptArgs()), SCRIPT_META)
}
/* c8 ignore stop */
