import path from 'node:path'
import process from 'node:process'

export type ArchiveEntryType = 'file' | 'directory' | 'symlink' | 'hardlink'

export interface ArchiveRecord {
  blob?: string | undefined
  linkPath?: string | undefined
  mode: number
  name: string
  size: number
  type: ArchiveEntryType
}

export interface MappedRecord extends ArchiveRecord {
  destination: string
  linkDestination?: string | undefined
  relative: string
  root: string
  rootIndex: number
}

export function isPathWithinRoot(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  return (
    relative === '' ||
    (!path.isAbsolute(relative) &&
      relative !== '..' &&
      !relative.startsWith(`..${path.sep}`))
  )
}

export function resolveMemberPath(
  member: string,
  workingDirectory: string,
  roots: readonly string[],
  label = 'member',
): { destination: string; relative: string; root: string; rootIndex: number } {
  if (
    !member ||
    member.includes('\0') ||
    member.startsWith('/') ||
    member.startsWith('\\') ||
    path.win32.parse(member).root !== ''
  ) {
    throw new Error(
      `Unsafe absolute or empty cache archive ${label} path: ${JSON.stringify(member)}`,
    )
  }
  const destination = path.resolve(
    workingDirectory,
    member.replace(/[\\/]+/g, path.sep),
  )
  const matches = roots
    .map((root, rootIndex) => ({
      root,
      rootIndex,
      relative: path.relative(root, destination),
    }))
    .filter(
      ({ relative }) =>
        relative === '' ||
        (!path.isAbsolute(relative) &&
          relative !== '..' &&
          !relative.startsWith(`..${path.sep}`)),
    )
    .toSorted((a, b) => b.root.length - a.root.length)
  const match = matches[0]
  if (!match) {
    throw new Error(
      `Cache archive path is outside the requested paths: ${JSON.stringify(member)}`,
    )
  }
  return {
    destination,
    relative: match.relative,
    root: match.root,
    rootIndex: match.rootIndex,
  }
}

export function mapArchiveRecords(
  records: readonly ArchiveRecord[],
  workingDirectory: string,
  paths: readonly string[],
): MappedRecord[] {
  if (paths.length === 0) {
    throw new Error('Cache restore requires at least one requested path.')
  }
  const roots = paths.map(item => path.resolve(workingDirectory, item))
  const seen = new Set<string>()
  const mapped = records.map(record => {
    const location = resolveMemberPath(record.name, workingDirectory, roots)
    const key =
      process.platform === 'win32'
        ? location.destination.toLowerCase()
        : location.destination
    if (seen.has(key)) {
      throw new Error(
        `Duplicate cache archive path: ${JSON.stringify(record.name)}`,
      )
    }
    seen.add(key)
    const result: MappedRecord = { ...record, ...location }
    if (record.type === 'symlink') {
      if (
        !record.linkPath ||
        path.isAbsolute(record.linkPath) ||
        path.win32.parse(record.linkPath).root !== ''
      ) {
        throw new Error(
          `Unsafe cache symlink target: ${JSON.stringify(record.linkPath)}`,
        )
      }
      const target = path.resolve(
        path.dirname(location.destination),
        record.linkPath.replace(/[\\/]+/g, path.sep),
      )
      const workspaceRelative = path.relative(workingDirectory, target)
      result.linkDestination = isPathWithinRoot(workingDirectory, target)
        ? target
        : resolveMemberPath(
            workspaceRelative,
            workingDirectory,
            roots,
            'symlink target',
          ).destination
    } else if (record.type === 'hardlink') {
      if (!record.linkPath) {
        throw new Error('Cache hardlink has no target.')
      }
      result.linkDestination = resolveMemberPath(
        record.linkPath,
        workingDirectory,
        roots,
        'hardlink target',
      ).destination
    }
    return result
  })
  const byDestination = new Map(
    mapped.map(record => [
      process.platform === 'win32'
        ? record.destination.toLowerCase()
        : record.destination,
      record,
    ]),
  )
  for (const record of mapped) {
    let parent = path.dirname(record.destination)
    while (parent !== record.destination) {
      const ancestor = byDestination.get(
        process.platform === 'win32' ? parent.toLowerCase() : parent,
      )
      if (ancestor && ancestor.type !== 'directory') {
        throw new Error(
          `Cache archive entry is nested under a non-directory: ${JSON.stringify(record.name)}`,
        )
      }
      const next = path.dirname(parent)
      if (next === parent) {
        break
      }
      parent = next
    }
  }
  for (const record of mapped) {
    if (record.type === 'hardlink') {
      const target = byDestination.get(
        process.platform === 'win32'
          ? record.linkDestination!.toLowerCase()
          : record.linkDestination!,
      )
      if (!target || target.type !== 'file') {
        throw new Error(
          `Cache hardlink target is not a regular archive file: ${JSON.stringify(record.linkPath)}`,
        )
      }
    }
  }
  return mapped
}
