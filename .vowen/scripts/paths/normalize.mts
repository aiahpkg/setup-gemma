import { fileURLToPath } from 'node:url'
import { isWin32 } from '../constants/platform.mts'

const DRIVE_LETTER_REGEXP = /^[A-Za-z]:$/
const MSYS_DRIVE_REGEXP = /^\/([a-zA-Z])($|\/)/

interface NormalizedPathState {
  collapsed: string
  segmentCount: number
  leadingDotDots: number
}

function isSeparatorCode(code: number): boolean {
  return code === 47 || code === 92
}

function skipSeparators(filepath: string, start: number): number {
  while (isSeparatorCode(filepath.charCodeAt(start))) {
    start += 1
  }
  return start
}

function indexOfSeparator(filepath: string, start: number): number {
  for (let index = start; index < filepath.length; index += 1) {
    if (isSeparatorCode(filepath.charCodeAt(index))) {
      return index
    }
  }
  return -1
}

function hasUncPrefix(filepath: string): boolean {
  const first = filepath.charCodeAt(0)
  return (
    filepath.length > 2 &&
    isSeparatorCode(first) &&
    filepath.charCodeAt(1) === first &&
    filepath.charCodeAt(2) !== first
  )
}

function hasUncShare(filepath: string): boolean {
  const serverStart = skipSeparators(filepath, 2)
  const serverEnd = indexOfSeparator(filepath, serverStart)
  return serverEnd > 2 && skipSeparators(filepath, serverEnd) < filepath.length
}

function normalizedPrefix(filepath: string): { prefix: string; start: number } {
  const namespaceKind = filepath.charCodeAt(2)
  if (
    filepath.length > 4 &&
    filepath.charCodeAt(3) === 92 &&
    (namespaceKind === 63 || namespaceKind === 46) &&
    filepath.charCodeAt(0) === 92 &&
    filepath.charCodeAt(1) === 92
  ) {
    return { prefix: '//', start: 2 }
  }
  if (hasUncPrefix(filepath) && hasUncShare(filepath)) {
    return { prefix: '//', start: 2 }
  }
  const start = skipSeparators(filepath, 0)
  return { prefix: start ? '/' : '', start }
}

function collapseParent(state: NormalizedPathState, prefix: string): void {
  if (state.segmentCount > 0) {
    const lastSeparatorIndex = state.collapsed.lastIndexOf('/')
    if (lastSeparatorIndex === -1) {
      state.collapsed = ''
      state.segmentCount = 0
      if (state.leadingDotDots > 0 && !prefix) {
        state.collapsed = '..'
        state.leadingDotDots = 1
      }
    } else {
      const lastSegment = state.collapsed.slice(lastSeparatorIndex + 1)
      if (lastSegment === '..') {
        state.collapsed += '/..'
        state.leadingDotDots += 1
      } else {
        state.collapsed = state.collapsed.slice(0, lastSeparatorIndex)
        state.segmentCount -= 1
      }
    }
  } else if (!prefix) {
    state.collapsed += `${state.collapsed.length === 0 ? '' : '/'}..`
    state.leadingDotDots += 1
  }
}

function appendSegment(
  state: NormalizedPathState,
  segment: string,
  prefix: string,
): void {
  if (segment.length === 0 || segment === '.') {
    return
  }
  if (segment === '..') {
    collapseParent(state, prefix)
  } else {
    state.collapsed += `${state.collapsed.length === 0 ? '' : '/'}${segment}`
    state.segmentCount += 1
  }
}

function msysDriveToNative(normalized: string): string {
  return isWin32()
    ? normalized.replace(
        MSYS_DRIVE_REGEXP,
        (_, letter: string, separator: string) =>
          `${letter.toUpperCase()}:${separator || '/'}`,
      )
    : normalized
}

function pathLikeToString(pathLike: string | Buffer | URL): string {
  if (typeof pathLike === 'string') {
    return pathLike
  }
  if (Buffer.isBuffer(pathLike)) {
    return pathLike.toString('utf8')
  }
  try {
    return fileURLToPath(pathLike)
  } catch {
    return decodeURIComponent(pathLike.pathname)
  }
}

function normalizeSingleSegment(segment: string, prefix: string): string {
  if (segment === '.' || segment.length === 0) {
    return prefix || '.'
  }
  if (segment === '..') {
    return prefix ? prefix.slice(0, -1) || '/' : '..'
  }
  return msysDriveToNative(prefix + segment)
}

export function normalizePath(pathLike: string | Buffer | URL): string {
  const filepath = pathLikeToString(pathLike)
  if (filepath.length === 0) {
    return '.'
  }
  if (filepath.length === 1) {
    return filepath.charCodeAt(0) === 92 ? '/' : filepath
  }

  const { prefix, start: initialStart } = normalizedPrefix(filepath)
  let start = initialStart
  let nextIndex = indexOfSeparator(filepath, start)
  if (nextIndex === -1) {
    return normalizeSingleSegment(filepath.slice(start), prefix)
  }

  const state: NormalizedPathState = {
    collapsed: '',
    segmentCount: 0,
    leadingDotDots: 0,
  }
  while (nextIndex !== -1) {
    appendSegment(state, filepath.slice(start, nextIndex), prefix)
    start = skipSeparators(filepath, nextIndex + 1)
    nextIndex = indexOfSeparator(filepath, start)
  }
  appendSegment(state, filepath.slice(start), prefix)
  if (state.collapsed.length === 0) {
    return prefix || '.'
  }
  if (
    DRIVE_LETTER_REGEXP.test(state.collapsed) &&
    isSeparatorCode(filepath.charCodeAt(2))
  ) {
    return msysDriveToNative(`${prefix}${state.collapsed}/`)
  }
  return msysDriveToNative(prefix + state.collapsed)
}

export function foldPathForCompare(pathLike: string | Buffer | URL): string {
  let normalized = normalizePath(pathLike)
  if (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1)
  }
  return isWin32() ? normalized.toLowerCase() : normalized
}
