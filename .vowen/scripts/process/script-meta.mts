/**
 * True when argv carries a bare `--`.
 *
 * `pnpm run <script> -- --flag` forwards the `--` to the script, and the argv
 * parser truncates there — every flag after it is DISCARDED, not collected as a
 * positional. The script then runs with default behaviour while the caller
 * believes they passed flags. That is merely confusing for a read-only script
 * and dangerous for a destructive one: `prune:branch-backups -- <flag>`
 * drops the trailing flag and performs a live run against every repo.
 *
 * Checked against `process.argv` because by the time parsing finishes the
 * dropped flags are unrecoverable — the parsed result cannot tell you what was
 * lost.
 */
export function hasBareDoubleDash(argv: readonly string[]): boolean {
  return argv.includes('--')
}

/**
 * The message shown when argv carries a bare `--`. Names the script so the
 * corrected command can be pasted directly.
 */
export function bareDoubleDashMessage(scriptName: string): string {
  return (
    'a bare `--` in the command line\n' +
    `  Where: the argv for ${scriptName}.\n` +
    '  Saw:   flags after `--`. The argv parser truncates there, so those ' +
    'flags were NOT applied and the script ran with its defaults.\n' +
    `  Fix:   drop the \`--\`, e.g. \`pnpm run ${scriptName} --json\`.`
  )
}

/**
 * A script's self-description, answered without running its side effect.
 * `--describe` prints `describe` verbatim — one line, what the script does —
 * so script inventories and agents can read purpose without opening the file.
 * `-h`/`--help` prints `describe`, a blank line, then `help`, which opens
 * with a `Usage:` line naming the sanctioned invocation and lists the flags
 * `main()` actually parses.
 */
export interface ScriptMeta {
  readonly commandBoundary?: '--exec' | 'exec' | undefined
  readonly heavyJob?: 'test' | 'coverage' | 'build' | 'type' | undefined
  /**
   * Forward every CLI argument to the child; only standalone --describe is
   * handled here.
   */
  readonly passthroughArgs?: boolean | undefined
  readonly json?: 'native' | 'result' | undefined
  readonly describe: string
  readonly help: string
}

/**
 * The help request found on argv, if any: `--describe` wins over `-h`/`--help`
 * when both are present (the narrower ask costs one line; printing both forms
 * for a mixed argv helps no caller). Pure — exported for tests.
 */
export function helpRequest(
  argv: readonly string[],
): 'describe' | 'help' | undefined {
  if (argv.includes('--describe')) {
    return 'describe'
  }
  if (argv.includes('-h') || argv.includes('--help')) {
    return 'help'
  }
  return undefined
}

/**
 * True when argv carries `--json` on its own — orthogonal to `helpRequest`,
 * which only reads `--describe`/`-h`/`--help`. A script's own `main()` calls
 * this to switch its RESULT output to structured JSON without re-parsing
 * argv itself; `--describe --json` (either order) is answered entirely by
 * the runner before `main()` runs and never reaches this predicate. Pure —
 * exported for tests and entry scripts.
 */
export function isJsonRequested(argv: readonly string[]): boolean {
  return argv.includes('--json')
}

/**
 * The text a help request prints: the one-liner alone for `--describe`, or
 * the one-liner + blank line + usage body for `--help`. Pure — exported for
 * tests.
 */
export function helpText(kind: 'describe' | 'help', meta: ScriptMeta): string {
  return kind === 'describe'
    ? meta.describe
    : `${meta.describe}\n\n${meta.help}`
}

/**
 * The `--describe --json` payload: the vowen CLI self-description manifest
 * (canonical schema: vowen `schemas/cli-describe.schema.json`),
 * minimal for a script — identity plus the one-line purpose; a script's flags
 * live in its `help` prose, not structured meta. Pure — exported for tests.
 */
export interface DescribeIdentity {
  readonly name: string
  readonly version: string
}

export function describeManifestText(
  meta: ScriptMeta,
  config: DescribeIdentity,
): string {
  const { name, version } = { __proto__: null, ...config } as DescribeIdentity
  return JSON.stringify(
    {
      $schema:
        'https://raw.githubusercontent.com/jdalton/vowen/main/schemas/cli-describe.schema.json',
      name,
      version,
      description: meta.describe,
    },
    undefined,
    2,
  )
}
