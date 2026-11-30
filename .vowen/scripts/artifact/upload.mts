/**
 * @file Vowen artifact upload CLI - the native port of the
 *   `actions/upload-artifact` step over the first-party artifact-service client
 *   (./client.mts). Zips the given paths and uploads them under one artifact
 *   name. An empty set follows the no-files policy; service failures are loud -
 *   What / Where / Saw-vs-wanted / Fix and a non-zero exit. Usage: node
 *   .vowen/scripts/artifact/upload.mts --name <name> --path <path>...
 */

import { getScriptArgs } from '../process/script-output.mts'

import { isErrnoException } from '../errors/predicates.mts'
import { errorMessage } from '../errors/message.mts'
import { getScriptLogger } from '../process/script-output.mts'

import { isMainModule } from '../process/is-main-module.mts'
import { runMain } from '../process/main/run.mts'
import { uploadArtifact } from './client.mts'
import { isValidArtifactRetentionDays } from './retention.mts'

import type { ScriptMeta } from '../process/main/run.mts'

const logger = getScriptLogger()

export interface ArtifactUploadArgs {
  name: string
  paths: string[]
  ifNoFilesFound: 'error' | 'ignore'
  retentionDays?: number | undefined
}

/**
 * Parse the CLI args: --name <name> (required) and --path <path> (repeatable,
 * at least one). Returns undefined + a usage string when unusable.
 */
export function parseUploadArgs(argv: readonly string[]): {
  args: ArtifactUploadArgs | undefined
  usageError: string | undefined
} {
  let name: string | undefined
  const paths: string[] = []
  let ifNoFilesFound: 'error' | 'ignore' = 'error'
  let retentionDays: number | undefined
  for (let i = 0, { length } = argv; i < length; i += 1) {
    const arg = argv[i]!
    if (arg === '--name') {
      name = argv[i + 1]
      i += 1
    } else if (arg === '--path') {
      const value = argv[i + 1]
      if (value !== undefined) {
        paths.push(value)
      }
      i += 1
    } else if (arg === '--retention-days') {
      retentionDays = Number(argv[i + 1])
      i += 1
    } else if (arg === '--if-no-files-found') {
      const value = argv[i + 1]
      if (value === 'error' || value === 'ignore') {
        ifNoFilesFound = value
      }
      i += 1
    }
  }
  if (
    retentionDays !== undefined &&
    !isValidArtifactRetentionDays(retentionDays)
  ) {
    return {
      args: undefined,
      usageError:
        'Invalid artifact retention. Where: --retention-days. Saw an invalid period; wanted 1 through 400 whole days. Fix: provide a positive whole number of days.',
    }
  }
  if (!name) {
    return {
      args: undefined,
      usageError:
        'What: --name names the artifact to upload. Where: artifact/upload.mts. Saw: --name absent; wanted --name <name>. Fix: pass --name <name>.',
    }
  }
  if (paths.length === 0) {
    return {
      args: undefined,
      usageError:
        'What: --path names a file or directory to upload. Where: artifact/upload.mts. Saw: no --path; wanted at least one --path <path>. Fix: pass --path <path> for every path to include.',
    }
  }
  return {
    args: {
      name,
      paths,
      ifNoFilesFound,
      ...(retentionDays !== undefined ? { retentionDays } : {}),
    },
    usageError: undefined,
  }
}

/**
 * Run the upload: parse argv, upload. Returns the process exit code.
 */
export async function runArtifactUpload(
  argv: readonly string[],
): Promise<number> {
  const { args, usageError } = parseUploadArgs(argv)
  if (!args) {
    logger.error(usageError ?? 'Unusable arguments.')
    return 1
  }
  try {
    const artifactId = await uploadArtifact(args.name, args.paths, {
      retentionDays: args.retentionDays,
    })
    logger.log(`Artifact uploaded: ${args.name} (id ${artifactId})`)
    return 0
  } catch (e) {
    if (
      args.ifNoFilesFound === 'ignore' &&
      isErrnoException(e) &&
      e.code === 'ERR_ARTIFACT_NO_FILES'
    ) {
      logger.log(
        `Artifact skipped: ${args.name} (no files, --if-no-files-found=ignore)`,
      )
      return 0
    }
    logger.error(errorMessage(e))
    return 1
  }
}

const SCRIPT_META: ScriptMeta = {
  describe: 'uploads the given paths as one named GitHub Actions artifact',
  help: `Usage: node .vowen/scripts/artifact/upload.mts --name <name> --path <path>...

  --name <name>  the artifact name to upload under (required)
  --path <path>  a file or directory to include (repeatable)
  --retention-days <days>  expires after 1 through 400 days, capped by repository policy`,
  json: 'result',
}

/* c8 ignore start - entrypoint guard; exercised via subprocess */
if (isMainModule(import.meta.url)) {
  runMain(() => runArtifactUpload(getScriptArgs()), SCRIPT_META)
}
/* c8 ignore stop */
