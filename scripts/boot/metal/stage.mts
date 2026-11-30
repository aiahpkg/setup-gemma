import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import {
  mkdir,
  open,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

const execute = promisify(execFile)
export const context = 32_768
export const maxContext = 131_072
export const tokenBase = 62 * 1024 ** 2
export const samplerLogitsBase = 56 * 1024 ** 2
export const samplerSyncBase = 57 * 1024 ** 2
export const vocab = 262_144
export const modelBase = 64 * 1024 ** 2
// The full float16 global KV cache at maxContext uses about 768 MiB.
// It lives after the mapped model and is touched only for requested positions.
export const ramSize = 3584 * 1024 ** 2
export const cacheMapBytes = 400 * 2 * 1024 ** 2
const pin = (
  await readFile(
    new URL('../../smolmaxxing/gemma.pin', import.meta.url),
    'utf8',
  )
).split('\n')
export const modelBytes = Number(pin[4])
// A PC NUMA memory range ends on an 8 MiB boundary. Only its tail needs a copy.
const alignment = 8 * 1024 ** 2
export const mappedBytes = Math.floor(modelBytes / alignment) * alignment
export function identity(stat: BigIntStats) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(',')
}
export const modelDigest = pin[3]
export async function stageGuest(
  dir: string,
  input: string | undefined,
  provision: (dir: string) => Promise<void>,
) {
  // The guest graph specializes the pinned E2B shapes and quantizations.
  if (
    modelDigest !==
    '8e30dff3ac4c8434c49a7036fa15564bdbb6044e42bf04550bf1a096ad7e6a52'
  ) {
    throw new Error(
      'Revalidate the bare-metal Gemma graph against the new model',
    )
  }
  await mkdir(dir, { mode: 0o700 })
  try {
    const modelPath = input ? await realpath(input) : join(dir, 'model.gguf')
    const tasks: Array<Promise<unknown>> = [provision(dir)]
    if (!input) {
      tasks.push(
        execute('python3', [
          fileURLToPath(
            new URL('../../smolmaxxing/download-model.py', import.meta.url),
          ),
          modelPath,
          '--group-ranges',
          '3',
        ]),
      )
    }
    for (const result of await Promise.allSettled(tasks)) {
      if (result.status === 'rejected') {
        throw result.reason
      }
    }
    await bindModel(dir, modelPath, Boolean(input))
  } catch (error) {
    await rm(dir, { recursive: true, force: true })
    throw error
  }
}

async function bindModel(dir: string, modelPath: string, verifyFile: boolean) {
  const file = await open(modelPath, 'r')
  try {
    const before = await file.stat({ bigint: true })
    if (before.size !== BigInt(modelBytes)) {
      throw new Error('Pinned model size differs')
    }
    const hash = verifyFile ? createHash('sha256') : undefined
    // Fresh downloads already verified every pinned range before returning.
    let offset = hash ? 0 : mappedBytes
    const tail: Buffer[] = []
    for await (const chunk of file.createReadStream({
      autoClose: false,
      start: offset,
      highWaterMark: 1024 ** 2,
    })) {
      hash?.update(chunk)
      if (offset + chunk.length > mappedBytes) {
        tail.push(chunk.subarray(Math.max(0, mappedBytes - offset)))
      }
      offset += chunk.length
    }
    if (
      (hash && hash.digest('hex') !== pin[3]) ||
      identity(await file.stat({ bigint: true })) !== identity(before)
    ) {
      throw new Error('Pinned model verification failed')
    }
    if (tail.length) {
      await writeFile(join(dir, 'tail.bin'), Buffer.concat(tail), {
        mode: 0o600,
      })
    }
    await writeFile(
      join(dir, modelDigest + '.json'),
      JSON.stringify({ modelPath, identity: identity(before) }),
      { mode: 0o600 },
    )
  } finally {
    await file.close()
  }
}
