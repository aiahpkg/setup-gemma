import { existsSync, readFileSync, statSync, realpathSync } from 'node:fs'
import { resolve, relative, isAbsolute } from 'node:path'

export interface ReleaseConfig {
  tag: string
  assets: string[]
}

export function insideFile(root: string, file: string): string {
  const absolute = resolve(root, file)
  const local = relative(root, absolute)
  if (
    isAbsolute(local) ||
    local === '..' ||
    local.startsWith('../') ||
    local.startsWith('..\\')
  ) {
    throw new Error(`Path escapes repository: ${file}`)
  }
  if (existsSync(absolute)) {
    const actual = relative(realpathSync(root), realpathSync(absolute))
    if (
      isAbsolute(actual) ||
      actual === '..' ||
      actual.startsWith('../') ||
      actual.startsWith('..\\')
    ) {
      throw new Error(`Path resolves outside repository: ${file}`)
    }
  }
  return absolute
}

export function checkNpmPackage(root: string, file = 'package.json'): string[] {
  const manifest = JSON.parse(readFileSync(insideFile(root, file), 'utf8'))
  const errors: string[] = []
  if (manifest.private === true) {
    errors.push('Package is private; npm publishing is disabled.')
  }
  if (typeof manifest.name !== 'string' || !manifest.name) {
    errors.push('Package needs a name.')
  }
  if (
    typeof manifest.version !== 'string' ||
    !/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(manifest.version)
  ) {
    errors.push('Package needs an explicit semantic version.')
  }
  if (!Array.isArray(manifest.files) || !manifest.files.length) {
    errors.push('Package needs an explicit files allowlist.')
  }
  return errors
}

export function checkGitHubRelease(
  root: string,
  config: ReleaseConfig,
): string[] {
  const errors: string[] = []
  if (
    typeof config.tag !== 'string' ||
    !config.tag.trim() ||
    /[\s~^:?*[\\]/.test(config.tag) ||
    config.tag.includes('..') ||
    config.tag.includes('@{')
  ) {
    errors.push('GitHub release needs a valid explicit tag.')
  }
  if (!Array.isArray(config.assets)) {
    return [
      ...errors,
      'Declare release assets explicitly (an empty list is allowed).',
    ]
  }
  const seen = new Set<string>()
  for (const asset of config.assets) {
    if (typeof asset !== 'string' || !asset) {
      errors.push('Release asset paths must be nonempty strings.')
      continue
    }
    if (seen.has(asset)) {
      errors.push(`Duplicate release asset: ${asset}`)
    }
    seen.add(asset)
    try {
      const file = insideFile(root, asset)
      if (!existsSync(file) || !statSync(file).isFile()) {
        errors.push(`Missing release asset: ${asset}`)
      }
    } catch (error) {
      errors.push((error as Error).message)
    }
  }
  return errors
}

export function releaseChecks(
  root: string,
  kind: 'publish' | 'release',
): string[] {
  const file = resolve(root, `.config/${kind}.json`)
  if (!existsSync(file)) {
    return [
      `Configure .config/${kind}.json. ${kind === 'release' ? 'Release means GitHub releases and assets.' : 'Publish means package distribution (npm, crates.io, Homebrew).'} No external operation was performed.`,
    ]
  }
  const config = JSON.parse(readFileSync(file, 'utf8'))
  if (kind === 'release') {
    return checkGitHubRelease(root, config)
  }
  if (config.registry !== 'npm') {
    return [
      'This local adapter supports npm only. Configure an explicit check recipe for crates.io or Homebrew; do not substitute a publish command.',
    ]
  }
  return checkNpmPackage(root, config.manifest ?? 'package.json')
}
