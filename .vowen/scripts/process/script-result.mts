export interface ScriptResult {
  readonly exitCode: number
  readonly data?: unknown | undefined
  readonly error?: string | undefined
}

export function renderScriptResult(result: ScriptResult): string {
  if (
    !Number.isInteger(result.exitCode) ||
    result.exitCode < 0 ||
    result.exitCode > 255
  ) {
    throw new Error(
      'Script result requires an integer exit code between 0 and 255.',
    )
  }
  return JSON.stringify({
    ok: result.exitCode === 0,
    exitCode: result.exitCode,
    ...(result.data === undefined ? {} : { data: result.data }),
    ...(result.error === undefined ? {} : { error: result.error }),
  })
}

export class ScriptExit extends Error {
  readonly exitCode: number

  constructor(exitCode: number) {
    if (!Number.isInteger(exitCode) || exitCode < 1 || exitCode > 255) {
      throw new Error(
        'Script abort requires an integer exit code between 1 and 255.',
      )
    }
    super(
      `Script stopped with exit code ${exitCode}. Review the preceding diagnostic and retry.`,
    )
    this.name = 'ScriptExit'
    this.exitCode = exitCode
  }
}

export function abortScript(exitCode: number): never {
  throw new ScriptExit(exitCode)
}
