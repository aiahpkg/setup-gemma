import {
  chmodSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  linkSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { mapArchiveRecords } from './paths.mts'
import type { MappedRecord } from './paths.mts'
import { scanCacheTar } from './read-tar.mts'
import type { CacheCompressionMethod } from '../tar-archive.mts'

export function exists(pathname: string): boolean {
  try {
    lstatSync(pathname)
    return true
  } catch (error) {
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'ENOENT'
    ) {
      return false
    }
    throw error
  }
}

export function canonicalRoot(root: string): string {
  if (exists(root) && lstatSync(root).isSymbolicLink()) {
    throw new Error(`Refusing to restore into a symlink cache path: ${root}`)
  }
  const missing: string[] = []
  let parent = root
  while (!exists(parent)) {
    const name = path.basename(parent)
    const next = path.dirname(parent)
    if (next === parent) {
      throw new Error(`Cache path has no existing parent: ${root}`)
    }
    missing.unshift(name)
    parent = next
  }
  const resolved = realpathSync(parent)
  return path.resolve(resolved, ...missing)
}

export function stagedPath(stage: string, record: MappedRecord): string {
  const root = path.join(stage, 'roots', String(record.rootIndex), 'contents')
  return record.relative === '' ? root : path.join(root, record.relative)
}

export function ensureStageParent(stage: string, target: string): void {
  const relative = path.relative(stage, path.dirname(target))
  if (
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error('Internal cache staging path escaped its root.')
  }
  mkdirSync(path.dirname(target), { recursive: true })
}

export function chmodStaged(record: MappedRecord, target: string): void {
  if (record.type === 'symlink' || record.type === 'hardlink') {
    return
  }
  try {
    chmodSync(target, record.mode & 0o777)
  } catch (error) {
    if (process.platform === 'win32') {
      return
    }
    throw error
  }
}

export function createStagedLinks(
  stage: string,
  records: readonly MappedRecord[],
): void {
  const byDestination = new Map(
    records.map(record => [record.destination, record]),
  )
  for (const record of records) {
    if (record.type !== 'hardlink') {
      continue
    }
    const targetRecord = byDestination.get(record.linkDestination!)
    if (!targetRecord) {
      throw new Error(`Cache hardlink target is missing: ${record.linkPath}`)
    }
    const destination = stagedPath(stage, record)
    ensureStageParent(stage, destination)
    linkSync(stagedPath(stage, targetRecord), destination)
  }
  for (const record of records) {
    if (record.type !== 'symlink') {
      continue
    }
    const destination = stagedPath(stage, record)
    ensureStageParent(stage, destination)
    const target = record.linkPath!.replace(/[\\/]+/g, path.sep)
    const targetRecord = byDestination.get(record.linkDestination!)
    symlinkSync(
      target,
      destination,
      targetRecord?.type === 'directory' ? 'dir' : 'file',
    )
  }
}

export function preflightDestinations(records: readonly MappedRecord[]): void {
  for (const record of records) {
    let current = record.destination
    for (;;) {
      if (exists(current)) {
        const info = lstatSync(current)
        if (info.isSymbolicLink()) {
          throw new Error(
            `Refusing to follow a symlink while restoring cache: ${current}`,
          )
        }
        const isTarget = current === record.destination
        if (!isTarget && !info.isDirectory()) {
          throw new Error(
            `Cache destination parent is not a directory: ${current}`,
          )
        }
        if (isTarget) {
          assertDestinationType(record, info)
        }
      }
      const parent = path.dirname(current)
      if (parent === current) {
        break
      }
      current = parent
    }
  }
}

export function assertDestinationType(
  record: MappedRecord,
  info: ReturnType<typeof lstatSync>,
): void {
  if (record.type === 'directory' && !info.isDirectory()) {
    throw new Error(
      `Cache destination type conflicts with archived directory: ${record.destination}`,
    )
  }
  if (record.type !== 'directory' && info.isDirectory()) {
    throw new Error(
      `Cache destination type conflicts with archived file: ${record.destination}`,
    )
  }
  if (record.type === 'symlink') {
    throw new Error(
      `Refusing to replace an existing cache path with an archive symlink: ${record.destination}`,
    )
  }
}

export type SymlinkKind = 'dir' | 'file'

export function archiveDirectoryPaths(
  records: readonly MappedRecord[],
): Set<string> {
  const directories = new Set<string>()
  for (const record of records) {
    if (record.type === 'directory') {
      directories.add(record.destination)
    }
    let parent = path.dirname(record.destination)
    while (parent !== record.destination) {
      directories.add(parent)
      const next = path.dirname(parent)
      if (next === parent) {
        break
      }
      parent = next
    }
  }
  return directories
}

export function symlinkKindsFor(
  records: readonly MappedRecord[],
): Map<string, SymlinkKind> {
  const byDestination = new Map(
    records.map(record => [record.destination, record]),
  )
  const archiveDirectories = archiveDirectoryPaths(records)
  const kinds = new Map<string, SymlinkKind>()
  for (const record of records) {
    if (record.type !== 'symlink') {
      continue
    }
    const target = record.linkDestination!
    const targetRecord = byDestination.get(target)
    const targetIsDirectory =
      targetRecord?.type === 'directory' ||
      archiveDirectories.has(target) ||
      (!targetRecord && exists(target) && lstatSync(target).isDirectory())
    kinds.set(record.destination, targetIsDirectory ? 'dir' : 'file')
  }
  return kinds
}

export function stageRecords(
  stage: string,
  roots: readonly string[],
  records: readonly MappedRecord[],
): string {
  const stageRoots = path.join(stage, 'roots')
  mkdirSync(stageRoots, { recursive: true })
  for (let index = 0; index < roots.length; index += 1) {
    mkdirSync(path.join(stageRoots, String(index)), { recursive: true })
  }
  for (const record of records) {
    stageRecord(stage, record)
  }
  createStagedLinks(stage, records)
  return stageRoots
}

export function stageRecord(stage: string, record: MappedRecord): void {
  const target = stagedPath(stage, record)
  ensureStageParent(stage, target)
  if (record.type === 'directory') {
    mkdirSync(target, { recursive: true, mode: record.mode & 0o777 })
  } else if (record.type === 'file') {
    if (!record.blob) {
      throw new Error('Cache archive file has no staged bytes.')
    }
    renameSync(record.blob, target)
    chmodStaged(record, target)
  }
}

export function publishRoots(
  stageRoots: string,
  records: readonly MappedRecord[],
  roots: readonly string[],
  symlinkKinds: ReadonlyMap<string, SymlinkKind>,
): void {
  const indexes = new Set(records.map(record => record.rootIndex))
  for (const index of indexes) {
    const source = path.join(stageRoots, String(index), 'contents')
    if (exists(source)) {
      publishEntry(source, roots[index]!, symlinkKinds)
    }
  }
}

export function publishDirectory(
  source: string,
  destination: string,
  symlinkKinds: ReadonlyMap<string, SymlinkKind>,
): void {
  const sourceInfo = lstatSync(source)
  const destinationInfo = exists(destination)
    ? lstatSync(destination)
    : undefined
  if (destinationInfo && !destinationInfo.isDirectory()) {
    throw new Error(
      `Cache destination type conflicts with archived directory: ${destination}`,
    )
  }
  if (!destinationInfo) {
    mkdirSync(path.dirname(destination), { recursive: true })
    mkdirSync(destination, { recursive: false, mode: sourceInfo.mode & 0o777 })
  }
  for (const name of readdirSync(source)) {
    publishEntry(
      path.join(source, name),
      path.join(destination, name),
      symlinkKinds,
    )
  }
  chmodSync(destination, sourceInfo.mode & 0o777)
}

export function publishSymlink(
  source: string,
  destination: string,
  kind: SymlinkKind,
): void {
  if (exists(destination)) {
    throw new Error(
      `Refusing to replace an existing cache path with an archive symlink: ${destination}`,
    )
  }
  mkdirSync(path.dirname(destination), { recursive: true })
  symlinkSync(
    requireLink(source),
    destination,
    process.platform === 'win32' ? kind : undefined,
  )
}

export function publishFile(source: string, destination: string): void {
  const destinationInfo = exists(destination)
    ? lstatSync(destination)
    : undefined
  if (destinationInfo?.isDirectory()) {
    throw new Error(
      `Cache destination type conflicts with archived file: ${destination}`,
    )
  }
  mkdirSync(path.dirname(destination), { recursive: true })
  if (destinationInfo) {
    rmSync(destination, { force: true })
  }
  try {
    renameSync(source, destination)
  } catch (error) {
    if (
      !(
        error &&
        typeof error === 'object' &&
        'code' in error &&
        error.code === 'EXDEV'
      )
    ) {
      throw error
    }
    copyFileSync(source, destination)
    rmSync(source, { force: true })
  }
}

export function publishEntry(
  source: string,
  destination: string,
  symlinkKinds: ReadonlyMap<string, SymlinkKind>,
): void {
  const sourceInfo = lstatSync(source)
  const destinationInfo = exists(destination)
    ? lstatSync(destination)
    : undefined
  if (destinationInfo?.isSymbolicLink()) {
    throw new Error(
      `Refusing to replace a symlink cache destination: ${destination}`,
    )
  }
  if (sourceInfo.isDirectory()) {
    publishDirectory(source, destination, symlinkKinds)
    return
  }
  if (sourceInfo.isSymbolicLink()) {
    publishSymlink(source, destination, symlinkKinds.get(destination) ?? 'file')
    return
  }
  if (!sourceInfo.isFile()) {
    throw new Error(`Unsupported staged cache entry: ${source}`)
  }
  publishFile(source, destination)
}

export function requireLink(source: string): string {
  // readlink is isolated so tests can inspect symlink publication behavior.
  return readlinkSync(source)
}

export interface RestoreArchiveOptions {
  tempDirectory?: string | undefined
}

export async function restoreValidatedCacheArchive(
  archivePath: string,
  method: CacheCompressionMethod,
  paths: readonly string[],
  workingDirectory: string,
  options: RestoreArchiveOptions = {},
): Promise<void> {
  const workspace = realpathSync(workingDirectory)
  const roots = paths.map(item => canonicalRoot(path.resolve(workspace, item)))
  const tempParent = options.tempDirectory ?? os.tmpdir()
  mkdirSync(tempParent, { recursive: true })
  const stage = mkdtempSync(path.join(tempParent, 'vowen-cache-restore-'))
  try {
    const records = await scanCacheTar(
      archivePath,
      method,
      path.join(stage, 'blobs'),
    )
    const mapped = mapArchiveRecords(records, workspace, roots)
    const symlinkKinds = symlinkKindsFor(mapped)
    const stageRoots = stageRecords(stage, roots, mapped)
    preflightDestinations(mapped)
    publishRoots(stageRoots, mapped, roots, symlinkKinds)
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}
