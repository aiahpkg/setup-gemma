/**
 * @file Minimal ZIP archive writer + reader for the artifact client - no
 *   third-party zip dependency. The artifact container is a ZIP of the staged
 *   paths; upload writes one, download reads one. Entries are
 *   deflate-compressed (method 8) via node:zlib's raw deflate, with a CRC32 per
 *   entry. The layout is the classic local-header + central-directory +
 *   end-of-central-directory triple; no zip64, no data descriptors, no
 *   multi-disk. An artifact's staged set is far under every limit. Writer and
 *   reader round-trip: the reader must reproduce exactly what the writer emits,
 *   and must also read an upstream actions/upload-artifact zip (which may carry
 *   data descriptors).
 */

import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib'

export interface ZipEntry {
  name: string
  data: Buffer
}

export interface ZipExtractionLimits {
  maxArchiveBytes?: number | undefined
  maxEntries?: number | undefined
  maxEntryBytes?: number | undefined
  maxTotalBytes?: number | undefined
}

function zipExtractionLimit(value: number | undefined): number {
  if (value === undefined) {
    return Number.POSITIVE_INFINITY
  }
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(
      'Invalid ZIP limit. Where: archive extraction. Saw an invalid byte or entry count; wanted a nonnegative safe integer. Fix: supply a valid extraction limit.',
    )
  }
  return value
}

function checkZipExtractionSize(size: number, limit: number): void {
  if (size > limit) {
    throw new Error(
      'ZIP extraction limit exceeded. Where: archive extraction. Saw an archive or entry exceeding its configured bound; wanted bounded output. Fix: reject this archive or configure the required trusted artifact size.',
    )
  }
}

const LOCAL_HEADER_SIGNATURE = 0x04_03_4b_50
const CENTRAL_HEADER_SIGNATURE = 0x02_01_4b_50
const END_OF_CENTRAL_DIRECTORY_SIGNATURE = 0x06_05_4b_50
const COMPRESSION_DEFLATE = 8
const COMPRESSION_STORE = 0

export const ZIP_MAX_BYTES = 0xff_ff_ff_fe
export const ZIP_MAX_ENTRIES = 0xff_fe

export interface ZipHeaderConfig {
  name: string
  crc: number
  compressedSize: number
  uncompressedSize: number
  offset: number
}

export function createZipHeaders(config: ZipHeaderConfig): {
  local: Buffer
  central: Buffer
} {
  const name = Buffer.from(config.name, 'utf8')
  if (
    name.length > 0xff_ff ||
    [config.compressedSize, config.uncompressedSize, config.offset].some(
      value =>
        !Number.isSafeInteger(value) || value < 0 || value > ZIP_MAX_BYTES,
    )
  ) {
    throw new RangeError(
      'ZIP entry exceeds classic ZIP limits. Where: archive headers. Saw an oversized size, offset or name; wanted fields below 4 GiB. Fix: split the artifact into smaller archives.',
    )
  }
  const local = Buffer.alloc(30 + name.length)
  local.writeUInt32LE(LOCAL_HEADER_SIGNATURE, 0)
  local.writeUInt16LE(20, 4)
  local.writeUInt16LE(0x08_00, 6)
  local.writeUInt16LE(COMPRESSION_DEFLATE, 8)
  local.writeUInt32LE(config.crc, 14)
  local.writeUInt32LE(config.compressedSize, 18)
  local.writeUInt32LE(config.uncompressedSize, 22)
  local.writeUInt16LE(name.length, 26)
  name.copy(local, 30)
  const central = Buffer.alloc(46 + name.length)
  central.writeUInt32LE(CENTRAL_HEADER_SIGNATURE, 0)
  central.writeUInt16LE(20, 4)
  central.writeUInt16LE(20, 6)
  central.writeUInt16LE(0x08_00, 8)
  central.writeUInt16LE(COMPRESSION_DEFLATE, 10)
  central.writeUInt32LE(config.crc, 16)
  central.writeUInt32LE(config.compressedSize, 20)
  central.writeUInt32LE(config.uncompressedSize, 24)
  central.writeUInt16LE(name.length, 28)
  central.writeUInt32LE(config.offset, 42)
  name.copy(central, 46)
  return { local, central }
}

export function createZipEnd(config: {
  entries: number
  centralSize: number
  centralOffset: number
}): Buffer {
  if (
    !Number.isSafeInteger(config.entries) ||
    config.entries < 0 ||
    config.entries > ZIP_MAX_ENTRIES ||
    [
      config.centralSize,
      config.centralOffset,
      config.centralOffset + config.centralSize + 22,
    ].some(
      value =>
        !Number.isSafeInteger(value) || value < 0 || value > ZIP_MAX_BYTES,
    )
  ) {
    throw new RangeError(
      'ZIP archive exceeds classic ZIP limits. Where: archive directory. Saw an oversized archive or entry count; wanted less than 4 GiB and 65535 entries. Fix: split the artifact into smaller archives.',
    )
  }
  const end = Buffer.alloc(22)
  end.writeUInt32LE(END_OF_CENTRAL_DIRECTORY_SIGNATURE, 0)
  end.writeUInt16LE(config.entries, 8)
  end.writeUInt16LE(config.entries, 10)
  end.writeUInt32LE(config.centralSize, 12)
  end.writeUInt32LE(config.centralOffset, 16)
  return end
}

/**
 * Write a ZIP archive from the given entries. Entry names are forward-slash
 * relative paths. Deterministic apart from the (zeroed) mod time so the same
 * input bytes give the same archive bytes.
 */
export function createZipArchive(entries: readonly ZipEntry[]): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const compressed = deflateRawSync(entry.data, { level: 9 })
    const crc = crc32(entry.data)
    const { local, central } = createZipHeaders({
      name: entry.name,
      crc,
      compressedSize: compressed.length,
      uncompressedSize: entry.data.length,
      offset,
    })
    localParts.push(local, compressed)
    centralParts.push(central)
    offset += local.length + compressed.length
  }

  const centralDirectory = Buffer.concat(centralParts)
  const eocd = createZipEnd({
    entries: entries.length,
    centralSize: centralDirectory.length,
    centralOffset: offset,
  })

  return Buffer.concat([...localParts, centralDirectory, eocd])
}

/**
 * Read a ZIP archive back into entries. Locates the end of central directory
 * by scanning for its signature from the tail, walks the central directory,
 * and inflates each entry (deflate method 8) or passes it through (store
 * method 0). Throws on a truncated or unrecognized archive - an artifact the
 * service could not have produced is a loud error, never a partial read.
 */
export function extractZipArchive(
  buffer: Buffer,
  limits: ZipExtractionLimits = {},
): ZipEntry[] {
  const maxArchiveBytes = zipExtractionLimit(limits.maxArchiveBytes)
  const maxEntries = zipExtractionLimit(limits.maxEntries)
  const maxEntryBytes = zipExtractionLimit(limits.maxEntryBytes)
  const maxTotalBytes = zipExtractionLimit(limits.maxTotalBytes)
  checkZipExtractionSize(buffer.length, maxArchiveBytes)
  let eocdOffset = -1
  for (
    let i = buffer.length - 22;
    i >= Math.max(0, buffer.length - 22 - 65_536);
    i -= 1
  ) {
    if (buffer.readUInt32LE(i) === END_OF_CENTRAL_DIRECTORY_SIGNATURE) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset === -1) {
    throw new Error(
      `The downloaded artifact is not a readable zip. Where: extractZipArchive. Saw: no end-of-central-directory signature in the tail ${Math.min(buffer.length, 65_558)} bytes; wanted a valid zip. Fix: re-download the artifact; if it persists, check the artifact upload.`,
    )
  }
  const entryCount = buffer.readUInt16LE(eocdOffset + 10)
  checkZipExtractionSize(entryCount, maxEntries)
  let cursor = buffer.readUInt32LE(eocdOffset + 16)
  const entries: ZipEntry[] = []
  let totalBytes = 0
  for (let i = 0; i < entryCount; i += 1) {
    if (buffer.readUInt32LE(cursor) !== CENTRAL_HEADER_SIGNATURE) {
      throw new Error(
        `The downloaded artifact has a corrupt central directory. Where: extractZipArchive entry ${i} at offset ${cursor}. Saw: signature 0x${buffer.readUInt32LE(cursor).toString(16)}; wanted 0x${CENTRAL_HEADER_SIGNATURE.toString(16)}. Fix: re-download the artifact.`,
      )
    }
    const compression = buffer.readUInt16LE(cursor + 10)
    const compressedSize = buffer.readUInt32LE(cursor + 20)
    const uncompressedSize = buffer.readUInt32LE(cursor + 24)
    const maxOutputBytes = Math.min(maxEntryBytes, maxTotalBytes - totalBytes)
    checkZipExtractionSize(uncompressedSize, maxOutputBytes)
    const nameLength = buffer.readUInt16LE(cursor + 28)
    const extraLength = buffer.readUInt16LE(cursor + 30)
    const commentLength = buffer.readUInt16LE(cursor + 32)
    const localOffset = buffer.readUInt32LE(cursor + 42)
    const name = buffer
      .subarray(cursor + 46, cursor + 46 + nameLength)
      .toString('utf8')

    // The local header's own name/extra lengths can differ from the central
    // entry's, so the data offset is derived from the local header, not the
    // central one.
    const localNameLength = buffer.readUInt16LE(localOffset + 26)
    const localExtraLength = buffer.readUInt16LE(localOffset + 28)
    const dataOffset = localOffset + 30 + localNameLength + localExtraLength
    const compressed = buffer.subarray(dataOffset, dataOffset + compressedSize)

    let data: Buffer
    if (compression === COMPRESSION_DEFLATE) {
      data = inflateRawSync(
        compressed,
        Number.isFinite(maxOutputBytes)
          ? { maxOutputLength: Math.max(1, maxOutputBytes) }
          : undefined,
      )
    } else if (compression === COMPRESSION_STORE) {
      checkZipExtractionSize(compressed.length, maxOutputBytes)
      data = Buffer.from(compressed)
    } else {
      throw new Error(
        `The downloaded artifact uses an unsupported compression. Where: extractZipArchive entry '${name}'. Saw: method ${compression}; wanted deflate (8) or store (0). Fix: re-upload the artifact with a supported method.`,
      )
    }
    checkZipExtractionSize(data.length, maxOutputBytes)
    totalBytes += data.length
    entries.push({ name, data })
    cursor += 46 + nameLength + extraLength + commentLength
  }
  return entries
}
