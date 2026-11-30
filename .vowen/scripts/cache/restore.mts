/**
 * @file Vowen cache restore CLI — the native port of the
 *   `actions/cache/restore` step over the first-party cache-service client
 *   (./client.mts). Restores the given paths from the cache service and
 *   mirrors the upstream action's outputs on GITHUB_OUTPUT
 *   (`cache-primary-key`, `cache-matched-key`, `cache-hit`), which the vowen
 *   composites consume: cache-pnpm-store reads `cache-hit`, setup-odai gates
 *   its model fill on `cache-matched-key`.
 *   A cache MISS is a normal result (exit 0, empty matched key); service
 *   errors warn and report a miss so the job can continue with a cold build.
 *   Usage:
 *   node .vowen/scripts/cache/restore.mts --path <path>... --key <key>
 *   [--restore-key <prefix>]...
 */

import { getScriptArgs } from '../process/script-output.mts'

import { errorMessage } from '../errors/message.mts'

import { isMainModule } from '../process/is-main-module.mts'
import { runMain } from '../process/main/run.mts'
import type { ScriptMeta } from '../process/main/run.mts'
import {
  appendGithubOutputLines,
  composeRestoreOutputLines,
  isExactKeyMatch,
  logCacheCliError,
  logCacheCliLine,
  parseCacheCliArgs,
} from './cache-cli.mts'
import { cacheModeSkipReason, restoreCache, saveCache } from './client.mts'

import type { ActionsCacheModule } from './cache-cli.mts'

export interface CacheRestoreDeps {
  appendOutput?: ((lines: readonly string[]) => void) | undefined
  loadModule?: (() => Promise<ActionsCacheModule>) | undefined
  log?: ((message: string) => void) | undefined
  logError?: ((message: string) => void) | undefined
}

function reportCacheMiss(config: {
  failOnMiss: boolean
  key: string
  log: (message: string) => void
  logError: (message: string) => void
}): number {
  config.log(`Cache not found for key: ${config.key}`)
  if (!config.failOnMiss) {
    return 0
  }
  config.logError(
    `What: cache miss with --fail-on-miss set.\n` +
      `Where: restore.mts --key ${config.key}.\n` +
      `Saw: no cache entry matched.\n` +
      `Fix: run the fill job first to populate the cache.\n`,
  )
  return 1
}

/**
 * Run the restore: parse argv, load the module, restore, publish outputs.
 * Returns the process exit code. Dependencies are injectable so the unit
 * suite drives it end-to-end with a mocked cache service.
 */
export async function runCacheRestore(
  argv: readonly string[],
  deps?: CacheRestoreDeps | undefined,
): Promise<number> {
  const log = deps?.log ?? logCacheCliLine
  const logError = deps?.logError ?? logCacheCliError
  const appendOutput =
    deps?.appendOutput ??
    ((lines: readonly string[]) => appendGithubOutputLines(lines))
  const { args, usageError } = parseCacheCliArgs(argv, {
    allowRestoreKeys: true,
    command: 'restore',
  })
  if (!args) {
    logError(usageError ?? 'Unusable arguments.')
    return 1
  }
  const modeSkipReason = cacheModeSkipReason('restore')
  if (modeSkipReason) {
    log(`Cache restore skipped for key '${args.key}' — ${modeSkipReason}.`)
    appendOutput(composeRestoreOutputLines(args.key, undefined))
    return 0
  }
  let matchedKey: string | undefined
  try {
    const loadModule =
      deps?.loadModule ??
      (() => Promise.resolve<ActionsCacheModule>({ restoreCache, saveCache }))
    const cacheModule = await loadModule()
    matchedKey = await cacheModule.restoreCache([...args.paths], args.key, [
      ...args.restoreKeys,
    ])
  } catch (e) {
    // A cache failure never fails the job — the step reports a miss and the
    // build proceeds cold, matching the upstream action's contract.
    log(`⚠️ cache restore skipped for key '${args.key}' — ${errorMessage(e)}`)
    appendOutput(composeRestoreOutputLines(args.key, undefined))
    return 0
  }
  appendOutput(composeRestoreOutputLines(args.key, matchedKey))
  if (matchedKey === undefined) {
    return reportCacheMiss({
      failOnMiss: argv.includes('--fail-on-miss'),
      key: args.key,
      log,
      logError,
    })
  } else {
    const exact = isExactKeyMatch(args.key, matchedKey)
    log(
      `Cache restored from key: ${matchedKey}${exact ? '' : ' (restore-key prefix match)'}`,
    )
  }
  return 0
}

const SCRIPT_META: ScriptMeta = {
  describe:
    'restore paths from the GitHub Actions cache service, mirroring actions/cache/restore outputs',
  help: `Usage: node .vowen/scripts/cache/restore.mts --path <path>... --key <key> [flags]

  --path <path>          path to restore (repeatable, required)
  --key <key>            primary cache key (required)
  --restore-key <prefix> fallback key prefix (repeatable)
  --fail-on-miss         exit 1 on a cache miss (mirrors fail-on-cache-miss: true)`,
  json: 'result',
}

/* c8 ignore start - entrypoint guard; exercised via subprocess */
if (isMainModule(import.meta.url)) {
  runMain(() => runCacheRestore(getScriptArgs()), SCRIPT_META)
}
/* c8 ignore stop */
