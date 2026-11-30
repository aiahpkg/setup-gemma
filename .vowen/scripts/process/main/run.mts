/**
 * @file Fail-soft entrypoint runner for vowen + repo CLI scripts. Wraps a
 *   script's `main()` so a throw / rejection can NEVER escape as an unhandled
 *   rejection + raw stack trace: the error is surfaced via the logger as a
 *   MESSAGE, never a stack, and the process exits non-zero. `main()` may return
 *   its exit code (or nothing → 0). This replaces the bare `void (async () => {
 *   process.exitCode = await main() })()` entry pattern, which crashes with a
 *   raw stack if `main()` throws. Enforced by
 *   `.vowen/scripts/check/entry-scripts-are-fail-soft.mts` (a vowen CLI entry
 *   must fail soft — never hard-crash the user). It also owns the whole-argv
 *   concerns every entry shares, so a new script inherits them instead of
 *   having to remember each: `--describe` prints the script's one-line purpose,
 *   `-h`/`--help` prints its usage (both from the {@link ScriptMeta} the entry
 *   passes, both BEFORE `main()` runs or any lock is taken), `--describe
 *   --json` (either order) prints the same identity as a machine-readable
 *   manifest instead, and a bare `--` in argv is refused before `main()`
 *   runs. Native JSON handlers explicitly declare `json: 'native'`.
 *   {@link isJsonRequested} lets a script's own `main()` switch its RESULT
 *   output to structured JSON without re-parsing argv itself. Enforced by
 *   `.vowen/scripts/check/entry-scripts-are-self-describing.mts` (every entry
 *   script answers --describe and --help without running its side effect).
 */

import { readFileSync } from 'node:fs'
import process from 'node:process'

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const logger = {
  log(message: string): void {
    process.stdout.write(`${message}\n`)
  },
  error(message: string): void {
    process.stderr.write(`${message}\n`)
  },
}

import {
  bareDoubleDashMessage,
  describeManifestText,
  hasBareDoubleDash,
  helpRequest,
  helpText,
  isJsonRequested,
} from '../script-meta.mts'
import type { ScriptMeta } from '../script-meta.mts'
export {
  bareDoubleDashMessage,
  describeManifestText,
  hasBareDoubleDash,
  helpRequest,
  helpText,
  isJsonRequested,
} from '../script-meta.mts'
export type { ScriptMeta, DescribeIdentity } from '../script-meta.mts'

import { renderScriptResult, ScriptExit } from '../script-result.mts'
import type { ScriptResult } from '../script-result.mts'

/**
 * The shape of a script `main()`: it returns an exit code, or nothing
 * (`undefined` / `void` -> exit 0), sync or async.
 */
type MainFn = () =>
  | number
  | undefined
  | void
  | ScriptResult
  | Promise<number | undefined | void | ScriptResult>

/**
 * The version stamped into a script's manifest: the invoking repo root's
 * `package.json` version. Fail-soft — a script must answer `--describe`
 * anywhere, including a cwd with no manifest at all.
 */
function repoVersion(): string {
  try {
    const parsed = JSON.parse(readFileSync('package.json', 'utf8')) as {
      version?: string | undefined
    }
    return parsed.version || '0.0.0'
  } catch {
    return '0.0.0'
  }
}

function scriptBasename(
  filePath: string | undefined,
  fallback: string,
): string {
  return filePath?.split(/[\\/]/u).pop() || fallback
}

/**
 * Run a script's `main()` FAIL-SOFT: set `process.exitCode` to its resolved
 * return (`?? 0`), and on ANY throw / rejection log the message (never a raw
 * stack) via the default logger and set `process.exitCode = 1`. Never rethrows,
 * so a vowen CLI can't crash the user with an unhandled stack. Call it inside
 * the entrypoint guard:
 *
 * @example
 *   ;```ts
 *   if (isMainModule(import.meta.url)) {
 *     runMain(main)
 *   }
 *   ```
 */
export function runMain(main: MainFn, meta?: ScriptMeta | undefined): void {
  void executeMain(main, meta)
}

/**
 * The awaitable core of {@link runMain} — set `process.exitCode` from `main()`'s
 * resolved return, or on any throw log the message + set exit code 1. A
 * `main()` that returns no number keeps whatever code it assigned itself, and
 * only an unclaimed code defaults to 0. Resolves, never rejects. Exported so
 * tests can await the settled result; production entrypoints call the
 * fire-and-forget {@link runMain}.
 */
export function runMainAsync(
  main: MainFn,
  meta?: ScriptMeta | undefined,
): Promise<void> {
  return executeMain(main, meta)
}

async function executeMain(
  main: MainFn,
  meta?: ScriptMeta | undefined,
): Promise<void> {
  const invocation = scriptInvocation(meta)
  if (!invocation) {
    return
  }
  const { json } = invocation
  try {
    await invokeScriptMain(main, meta, { json })
  } catch (e) {
    const exitCode = e instanceof ScriptExit ? e.exitCode : 1
    if (json) {
      logger.log(renderScriptResult({ exitCode, error: errorMessage(e) }))
    } else {
      logger.error(errorMessage(e))
    }
    process.exitCode = exitCode
  }
}

function isDescribeRequest(args: string[]): boolean {
  return (
    args.includes('--describe') &&
    args.every(arg => arg === '--describe' || arg === '--json')
  )
}

function scriptInvocation(
  meta?: ScriptMeta | undefined,
): { json: boolean } | undefined {
  const argumentsList = process.argv.slice(2)
  if (meta?.passthroughArgs) {
    if (isDescribeRequest(argumentsList)) {
      answerScriptHelp(argumentsList, meta)
      return
    }
    return { json: false }
  }
  const boundary = meta?.commandBoundary
    ? argumentsList.indexOf(meta.commandBoundary)
    : -1
  const argv = boundary < 0 ? argumentsList : argumentsList.slice(0, boundary)
  if (answerScriptHelp(argv, meta)) {
    return
  }
  const json = isJsonRequested(argv)
  if (json && !meta?.json) {
    logger.log(
      renderScriptResult({
        exitCode: 1,
        error: 'This script has not declared JSON execution support.',
      }),
    )
    process.exitCode = 1
    return
  }
  if (hasBareDoubleDash(argv)) {
    // Refuse rather than guess. Silently dropping flags fails OPEN, which for a
    // destructive script means running live when a preview was requested.
    const scriptName = scriptBasename(process.argv[1], 'this script')
    const error = bareDoubleDashMessage(scriptName)
    if (json) {
      logger.log(renderScriptResult({ exitCode: 1, error }))
    } else {
      logger.error(error)
    }
    process.exitCode = 1
    return
  }
  return { json }
}

function answerScriptHelp(
  argv: string[],
  meta?: ScriptMeta | undefined,
): boolean {
  if (meta) {
    // Answered before the bare-`--` refusal, before any lock, before main():
    // a help request must succeed even on an argv the script would refuse,
    // and while another holder has the repo lock.
    const request = helpRequest(argv)
    if (request) {
      if (request === 'describe' && argv.includes('--json')) {
        logger.log(
          describeManifestText(meta, {
            name: scriptBasename(process.argv[1], 'script'),
            version: repoVersion(),
          }),
        )
      } else {
        logger.log(helpText(request, meta))
      }
      process.exitCode = 0
      return true
    }
  }
  return false
}

function applyScriptExitCode(result: number | void | ScriptResult): void {
  const code =
    typeof result === 'object' && result !== null ? result.exitCode : result
  if (typeof code === 'number') {
    process.exitCode = code
  } else if (!process.exitCode) {
    process.exitCode = 0
  }
}

async function invokeScriptMain(
  main: MainFn,
  meta: ScriptMeta | undefined,
  config: { json: boolean },
): Promise<void> {
  const settings = { __proto__: null, ...config }
  const { json } = settings
  let result: Awaited<ReturnType<MainFn>>
  if (meta?.heavyJob) {
    const { withHeavyJob } = await import('../job/heavy/admission.mts')
    result = await withHeavyJob({
      job: meta.heavyJob,
      run: async () => await main(),
    })
  } else {
    result = await main()
  }
  applyScriptExitCode(result)
  if (!json && typeof result === 'object' && result?.error) {
    logger.error(result.error)
  }
  if (json && meta?.json === 'result') {
    logger.log(
      renderScriptResult({
        ...(typeof result === 'object' && result !== null ? result : {}),
        exitCode: Number(process.exitCode ?? 0),
      }),
    )
  }
}
