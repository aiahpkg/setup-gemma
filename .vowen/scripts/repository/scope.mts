import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { extname, isAbsolute, resolve, relative } from 'node:path'

export type Scope = 'modified' | 'staged' | 'all'
export interface FileTool {
  name: string
  extensions: string[]
  check: string[]
  fix: string[]
}

export function parseScope(args: string[]): { scope: Scope; files: string[] } {
  let scope: Scope = 'modified'
  const selected = args.filter(arg =>
    ['--all', '--staged', '--modified', '--changed'].includes(arg),
  )
  if (selected.includes('--all')) {
    scope = 'all'
  } else if (selected.includes('--staged')) {
    scope = 'staged'
  }
  const files = args.filter(arg => !selected.includes(arg))
  for (const file of files) {
    if (file.startsWith('-')) {
      throw new Error(`Unknown scope option: ${file}`)
    }
  }
  return { scope, files }
}

export function gitOutput(root: string, args: string[]): string {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' })
  if (result.error || result.status !== 0) {
    throw new Error(
      `Cannot determine Git scope: ${result.stderr || result.error?.message || 'git failed'}`,
    )
  }
  return result.stdout
}

export function scopedFiles(
  root: string,
  args: string[],
  git = gitOutput,
): string[] {
  const { scope, files } = parseScope(args)
  let paths = files
  if (!paths.length) {
    if (scope === 'all') {
      paths = git(root, [
        'ls-files',
        '-z',
        '--cached',
        '--others',
        '--exclude-standard',
      ]).split('\0')
    } else if (scope === 'staged') {
      paths = git(root, [
        'diff',
        '--cached',
        '--name-only',
        '-z',
        '--diff-filter=ACMR',
      ]).split('\0')
    } else {
      const staged = git(root, [
        'diff',
        '--cached',
        '--name-only',
        '-z',
        '--diff-filter=ACMR',
      ])
      const modified = git(root, [
        'diff',
        '--name-only',
        '-z',
        '--diff-filter=ACMR',
      ])
      const untracked = git(root, [
        'ls-files',
        '--others',
        '--exclude-standard',
        '-z',
      ])
      paths = [staged, modified, untracked].flatMap(value => value.split('\0'))
    }
  }
  const lock = resolve(root, '.vowen/snippets.lock.json')
  const owned = existsSync(lock)
    ? (JSON.parse(readFileSync(lock, 'utf8')).files ?? {})
    : {}
  const result = [...new Set(paths.filter(Boolean))]
    .map(file => {
      const absolute = resolve(root, file)
      const local = relative(root, absolute).replaceAll('\\', '/')
      if (isAbsolute(local) || local === '..' || local.startsWith('../')) {
        throw new Error(`File is outside the repository: ${file}`)
      }
      return local
    })
    .filter(file => {
      if (
        file
          .split('/')
          .some(part =>
            ['.git', 'node_modules', 'dist', '.cache'].includes(part),
          ) ||
        Object.hasOwn(owned, file)
      ) {
        return false
      }
      const info = lstatSync(resolve(root, file), { throwIfNoEntry: false })
      if (!info?.isFile() || info.isSymbolicLink()) {
        return false
      }
      const actual = relative(
        realpathSync(root),
        realpathSync(resolve(root, file)),
      )
      if (
        isAbsolute(actual) ||
        actual === '..' ||
        actual.startsWith('../') ||
        actual.startsWith('..\\')
      ) {
        throw new Error(`File resolves outside repository: ${file}`)
      }
      return true
    })
    .toSorted()
  if (scope === 'staged') {
    const staged = new Set(
      git(root, [
        'diff',
        '--cached',
        '--name-only',
        '-z',
        '--diff-filter=ACMR',
      ]).split('\0'),
    )
    const unselected = result.filter(file => !staged.has(file))
    if (unselected.length) {
      throw new Error(`Files are not staged: ${unselected.join(', ')}`)
    }
    const unstaged = new Set(
      git(root, ['diff', '--name-only', '-z']).split('\0'),
    )
    const partial = result.filter(file => unstaged.has(file))
    if (partial.length) {
      throw new Error(
        `Partially staged files need index-aware tooling: ${partial.join(', ')}. Stage the intended content or use --modified; the working copy will not be passed off as staged content.`,
      )
    }
  }
  return result
}

export function toolCommands(
  files: string[],
  tools: FileTool[],
  fix: boolean,
): string[][] {
  const commands: string[][] = []
  for (const tool of tools) {
    const matching = files.filter(file =>
      tool.extensions.includes(extname(file).toLowerCase()),
    )
    if (!matching.length) {
      continue
    }
    const command = fix ? tool.fix : tool.check
    if (!command?.length || !command.includes('{files}')) {
      throw new Error(
        `Configure ${tool.name} with a {files} argument placeholder`,
      )
    }
    commands.push(
      command.flatMap(arg =>
        arg === '{files}' ? matching.map(file => `./${file}`) : [arg],
      ),
    )
  }
  return commands
}
