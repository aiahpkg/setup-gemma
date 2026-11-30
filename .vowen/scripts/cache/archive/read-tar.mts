import {
  createReadStream,
  mkdirSync,
  openSync,
  closeSync,
  writeSync,
} from 'node:fs'
import path from 'node:path'
import { createGunzip, createZstdDecompress } from 'node:zlib'

import type { CacheCompressionMethod } from '../tar-archive.mts'
import type { ArchiveRecord, ArchiveEntryType } from './paths.mts'

const BLOCK = 512
const MAX_METADATA_BYTES = 1024 * 1024
const MAX_TOTAL_METADATA_BYTES = 64 * 1024 * 1024
const MAX_ENTRIES = 2_000_000

export class ArchiveReader {
  private readonly iterator: AsyncIterator<Buffer>
  private current = Buffer.alloc(0)
  private offset = 0
  private ended = false

  constructor(stream: AsyncIterable<Buffer>) {
    this.iterator = stream[Symbol.asyncIterator]()
  }

  async some(maxBytes: number): Promise<Buffer> {
    while (this.offset === this.current.length && !this.ended) {
      const next = await this.iterator.next()
      this.ended = next.done === true
      this.current = this.ended ? Buffer.alloc(0) : Buffer.from(next.value)
      this.offset = 0
    }
    if (this.ended) {
      return Buffer.alloc(0)
    }
    const end = Math.min(this.current.length, this.offset + maxBytes)
    const result = this.current.subarray(this.offset, end)
    this.offset = end
    return result
  }

  async exact(size: number, eofAllowed = false): Promise<Buffer | undefined> {
    if (size === 0) {
      return Buffer.alloc(0)
    }
    const chunks: Buffer[] = []
    let total = 0
    while (total < size) {
      const chunk = await this.some(size - total)
      if (chunk.length === 0) {
        if (total === 0 && eofAllowed) {
          return undefined
        }
        throw new Error('Cache archive is truncated.')
      }
      chunks.push(chunk)
      total += chunk.length
    }
    return total === size && chunks.length === 1
      ? chunks[0]
      : Buffer.concat(chunks, size)
  }

  async skip(size: number): Promise<void> {
    let remaining = size
    while (remaining > 0) {
      const chunk = await this.some(Math.min(remaining, 64 * 1024))
      if (chunk.length === 0) {
        throw new Error('Cache archive is truncated.')
      }
      remaining -= chunk.length
    }
  }

  async finishZeroPadding(): Promise<void> {
    for (;;) {
      const chunk = await this.some(64 * 1024)
      if (chunk.length === 0) {
        return
      }
      if (chunk.some(byte => byte !== 0)) {
        throw new Error('Cache archive contains data after its end marker.')
      }
    }
  }
}

export function textField(
  header: Buffer,
  start: number,
  length: number,
): string {
  const field = header.subarray(start, start + length)
  const end = field.indexOf(0)
  const value = field.subarray(0, end < 0 ? field.length : end).toString('utf8')
  if (value.includes('\uFFFD')) {
    throw new Error('Cache archive contains an invalid UTF-8 path.')
  }
  return value
}

export function tarNumber(field: Buffer, label: string): number {
  if (field[0]! & 0x80) {
    if (field[0]! & 0x40) {
      throw new Error(`Cache archive has a negative ${label}.`)
    }
    let value = BigInt(field[0]! & 0x7f)
    for (let index = 1; index < field.length; index += 1) {
      value = (value << 8n) | BigInt(field[index]!)
    }
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(`Cache archive ${label} is too large.`)
    }
    return Number(value)
  }
  const value = field
    .toString('ascii')
    .replace(/[\0 ]+$/u, '')
    .replace(/^\0+/u, '')
  if (!/^[0-7]*$/u.test(value)) {
    throw new Error(`Cache archive has an invalid ${label}.`)
  }
  const parsed = value ? Number.parseInt(value, 8) : 0
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`Cache archive ${label} is too large.`)
  }
  return parsed
}

export function verifyHeader(header: Buffer): void {
  const raw = header
    .subarray(148, 156)
    .toString('ascii')
    .replace(/[\0 ]+$/u, '')
    .trim()
  if (!/^[0-7]+$/u.test(raw)) {
    throw new Error('Cache archive has an invalid header checksum.')
  }
  const expected = Number.parseInt(raw, 8)
  let unsigned = 0
  let signed = 0
  for (let index = 0; index < BLOCK; index += 1) {
    const byte = index >= 148 && index < 156 ? 32 : header[index]!
    unsigned += byte
    signed += byte > 127 ? byte - 256 : byte
  }
  if (expected !== unsigned && expected !== signed) {
    throw new Error('Cache archive header checksum does not match.')
  }
}

export function parsePax(buffer: Buffer): Map<string, string> {
  const values = new Map<string, string>()
  let offset = 0
  while (offset < buffer.length) {
    const space = buffer.indexOf(0x20, offset)
    if (space < 0) {
      throw new Error('Cache archive has malformed PAX metadata.')
    }
    const lengthText = buffer.toString('ascii', offset, space)
    if (!/^\d+$/u.test(lengthText)) {
      throw new Error('Cache archive has malformed PAX metadata length.')
    }
    const length = Number(lengthText)
    if (
      !Number.isSafeInteger(length) ||
      length <= space - offset + 2 ||
      offset + length > buffer.length
    ) {
      throw new Error('Cache archive has malformed PAX metadata length.')
    }
    const record = buffer.subarray(space + 1, offset + length - 1)
    if (buffer[offset + length - 1] !== 0x0a) {
      throw new Error('Cache archive has malformed PAX metadata terminator.')
    }
    const equals = record.indexOf(0x3d)
    if (equals <= 0) {
      throw new Error('Cache archive has malformed PAX key/value data.')
    }
    const key = record.subarray(0, equals).toString('utf8')
    const value = record.subarray(equals + 1).toString('utf8')
    if (
      !key ||
      key.includes('\uFFFD') ||
      value.includes('\uFFFD') ||
      value.includes('\0')
    ) {
      throw new Error('Cache archive has invalid PAX text.')
    }
    if (key.startsWith('GNU.sparse')) {
      throw new Error('Sparse cache archive entries are unsupported.')
    }
    values.set(key, value)
    offset += length
  }
  return values
}

export function paxSize(value: string | undefined, fallback: number): number {
  if (value === undefined) {
    return fallback
  }
  if (!/^\d+$/u.test(value)) {
    throw new Error('Cache archive has an invalid PAX size.')
  }
  const size = Number(value)
  if (!Number.isSafeInteger(size)) {
    throw new Error('Cache archive PAX size is too large.')
  }
  return size
}

export function headerRecord(header: Buffer): {
  name: string
  link: string
  mode: number
  size: number
  type: string
} {
  verifyHeader(header)
  const magic = header.subarray(257, 263).toString('ascii')
  if (magic !== 'ustar\0' && magic !== 'ustar ') {
    throw new Error('Cache archive header is not POSIX USTAR format.')
  }
  const name = textField(header, 0, 100)
  const prefix = textField(header, 345, 155)
  const link = textField(header, 157, 100)
  const type = header[156] === 0 ? '' : String.fromCharCode(header[156]!)
  return {
    name: prefix ? `${prefix}/${name}` : name,
    link,
    mode: tarNumber(header.subarray(100, 108), 'mode'),
    size: tarNumber(header.subarray(124, 136), 'entry size'),
    type,
  }
}

export function entryType(type: string): ArchiveEntryType {
  if (type === '' || type === '0' || type === '7') {
    return 'file'
  }
  if (type === '5') {
    return 'directory'
  }
  if (type === '2') {
    return 'symlink'
  }
  if (type === '1') {
    return 'hardlink'
  }
  throw new Error(
    `Unsupported cache archive entry type: ${JSON.stringify(type)}`,
  )
}

/**
 * GitHub's tar writer can include an empty, zero-byte entry for the archive
 * root. GNU tar ignores it; keep the safe reader compatible with that entry.
 */
export function isArchiveRootEntry(record: ArchiveRecord): boolean {
  return (
    (record.name === '' && record.size === 0) ||
    (record.type === 'directory' &&
      (record.name === '.' || record.name === './'))
  )
}

export function setPax(
  options: { global: Map<string, string>; local: Map<string, string> },
  values: Map<string, string>,
  global: boolean,
): void {
  if (global) {
    for (const [key, value] of values) {
      options.global.set(key, value)
    }
  } else {
    options.local = values
  }
}

export function decodeLongName(buffer: Buffer): string {
  const nul = buffer.indexOf(0)
  const value = buffer
    .subarray(0, nul < 0 ? buffer.length : nul)
    .toString('utf8')
    .replace(/\n$/u, '')
  if (!value || value.includes('\uFFFD')) {
    throw new Error('Cache archive has an invalid GNU long name.')
  }
  return value
}

export function decompressed(
  archivePath: string,
  method: CacheCompressionMethod,
): AsyncIterable<Buffer> {
  const input = createReadStream(archivePath)
  const output =
    method === 'gzip'
      ? input.pipe(createGunzip())
      : input.pipe(createZstdDecompress())
  return output
}

export interface ExtensionState {
  global: Map<string, string>
  local: Map<string, string>
  metadataBytes: number
  longName?: string | undefined
  longLink?: string | undefined
}

export async function readExtension(
  reader: ArchiveReader,
  raw: ReturnType<typeof headerRecord>,
  state: ExtensionState,
): Promise<boolean> {
  if (!['x', 'g', 'L', 'K'].includes(raw.type)) {
    return false
  }
  if (raw.size > MAX_METADATA_BYTES) {
    throw new Error('Cache archive metadata is too large.')
  }
  state.metadataBytes += raw.size
  if (state.metadataBytes > MAX_TOTAL_METADATA_BYTES) {
    throw new Error('Cache archive contains too much metadata.')
  }
  const body = (await reader.exact(raw.size))!
  await reader.skip(Math.ceil(raw.size / BLOCK) * BLOCK - raw.size)
  if (raw.type === 'x' || raw.type === 'g') {
    setPax(state, parsePax(body), raw.type === 'g')
  } else if (raw.type === 'L') {
    state.longName = decodeLongName(body)
  } else {
    state.longLink = decodeLongName(body)
  }
  return true
}

export async function writeFileBody(
  reader: ArchiveReader,
  size: number,
  blob: string,
): Promise<void> {
  const fd = openSync(blob, 'wx', 0o600)
  try {
    let remaining = size
    while (remaining > 0) {
      const chunk = await reader.some(Math.min(remaining, 64 * 1024))
      if (chunk.length === 0) {
        throw new Error('Cache archive is truncated inside a file entry.')
      }
      let offset = 0
      while (offset < chunk.length) {
        offset += writeSync(fd, chunk, offset, chunk.length - offset)
      }
      remaining -= chunk.length
    }
  } finally {
    closeSync(fd)
  }
  await reader.skip(Math.ceil(size / BLOCK) * BLOCK - size)
}

export async function readMember(
  reader: ArchiveReader,
  raw: ReturnType<typeof headerRecord>,
  state: ExtensionState,
  blobDirectory: string,
  index: number,
): Promise<ArchiveRecord> {
  const values = new Map([...state.global, ...state.local])
  const paxName = values.get('path')
  const name = paxName ? paxName : (state.longName ?? raw.name)
  const linkPath = values.get('linkpath') ?? state.longLink ?? raw.link
  const size = paxSize(values.get('size'), raw.size)
  const type = entryType(raw.type)
  if (!name && type === 'file' && size > 0) {
    throw new Error(
      `Cache archive ${type} entry has an empty path (tar type ${JSON.stringify(raw.type)}; header path ${JSON.stringify(raw.name)}).`,
    )
  }
  state.metadataBytes += Buffer.byteLength(name) + Buffer.byteLength(linkPath)
  if (state.metadataBytes > MAX_TOTAL_METADATA_BYTES) {
    throw new Error('Cache archive contains too much path metadata.')
  }
  if (type !== 'file' && size !== 0) {
    throw new Error('Non-file cache archive entry has a nonzero size.')
  }
  const record: ArchiveRecord = { mode: raw.mode & 0o777, name, size, type }
  if (type === 'symlink' || type === 'hardlink') {
    record.linkPath = linkPath
  }
  if (type === 'file') {
    const blob = path.join(blobDirectory, String(index))
    await writeFileBody(reader, size, blob)
    record.blob = blob
  } else {
    await reader.skip(Math.ceil(size / BLOCK) * BLOCK - size)
  }
  state.local.clear()
  state.longName = undefined
  state.longLink = undefined
  return record
}

export async function scanCacheTar(
  archivePath: string,
  method: CacheCompressionMethod,
  blobDirectory: string,
): Promise<ArchiveRecord[]> {
  mkdirSync(blobDirectory, { recursive: true })
  const reader = new ArchiveReader(decompressed(archivePath, method))
  const records: ArchiveRecord[] = []
  const state: ExtensionState = {
    global: new Map<string, string>(),
    local: new Map<string, string>(),
    metadataBytes: 0,
  }
  let zeros = 0
  let headers = 0
  let memberIndex = 0
  for (;;) {
    const header = await reader.exact(BLOCK, true)
    if (!header) {
      break
    }
    if (header.every(byte => byte === 0)) {
      zeros += 1
      if (zeros === 2) {
        await reader.finishZeroPadding()
        break
      }
      continue
    }
    if (zeros > 0) {
      throw new Error(
        'Cache archive has a single zero block before another entry.',
      )
    }
    headers += 1
    if (headers > MAX_ENTRIES) {
      throw new Error('Cache archive contains too many entries.')
    }
    const raw = headerRecord(header)
    if (await readExtension(reader, raw, state)) {
      continue
    }
    const record = await readMember(
      reader,
      raw,
      state,
      blobDirectory,
      memberIndex++,
    )
    // The root itself is not a cache path to publish. Its child entries are
    // still validated against the requested roots and restored normally.
    if (!isArchiveRootEntry(record)) {
      records.push(record)
    }
  }
  if (zeros !== 2) {
    throw new Error('Cache archive is missing its end marker.')
  }
  if (state.local.size || state.longName || state.longLink) {
    throw new Error('Cache archive ends with incomplete metadata.')
  }
  return records
}
