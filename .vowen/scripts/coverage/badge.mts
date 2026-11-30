import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { coverageBadge } from '../../../.config/coverage/accumulate.mts'

const badgePath = 'assets/coverage.svg'
const existingBadge =
  /<picture><img src="(?:https:\/\/raw\.githubusercontent\.com\/[^"\s]+\/)?(?:\.\/)?assets\/(?:repo\/)?coverage\.svg(?:\?v=[^"]+)?"[^>]*\/><\/picture>/

interface LineCounts {
  covered: number
  total: number
}

export function sourceLinePercent(
  root: string,
  report: Record<string, { lines?: LineCounts } | null>,
): number {
  const sourcePrefix = resolve(root, 'src') + sep
  let covered = 0
  let total = 0
  for (const [file, entry] of Object.entries(report)) {
    if (!resolve(root, file).startsWith(sourcePrefix)) {
      continue
    }
    const lines = entry?.lines
    if (
      !lines ||
      !Number.isSafeInteger(lines.covered) ||
      !Number.isSafeInteger(lines.total) ||
      lines.covered < 0 ||
      lines.covered > lines.total
    ) {
      throw new Error('Invalid line coverage for ' + file)
    }
    covered += lines.covered
    total += lines.total
  }
  if (total === 0) {
    throw new Error(
      'Expected per-file line coverage for executable files under src/',
    )
  }
  return (covered / total) * 100
}

export function updateCoverageBadge(root: string, reportPath: string): void {
  const report = JSON.parse(readFileSync(resolve(root, reportPath), 'utf8'))
  const badge = coverageBadge('Source lines', sourceLinePercent(root, report))
  const hash = createHash('sha256').update(badge).digest('hex').slice(0, 12)
  const picture = `<picture><img src="${badgePath}?v=${hash}" height="20" alt="Source line coverage" /></picture>`
  const readmePath = resolve(root, 'README.md')
  const readme = readFileSync(readmePath, 'utf8')
  const updated = existingBadge.test(readme)
    ? readme.replace(existingBadge, picture)
    : readme.replace(/^(# [^\r\n]+)/m, `$1\n\n${picture}`)
  if (!updated.includes(picture)) {
    throw new Error('Expected a README title or an existing coverage badge')
  }
  const output = resolve(root, badgePath)
  mkdirSync(dirname(output), { recursive: true })
  writeFileSync(output, badge)
  writeFileSync(readmePath, updated)
}

export function main(args: string[], root = process.cwd()): void {
  if (args.length > 1 || args[0]?.startsWith('-')) {
    throw new Error(
      'Usage: node .vowen/scripts/coverage/badge.mts [coverage-summary.json]',
    )
  }
  updateCoverageBadge(root, args[0] ?? 'coverage/coverage-summary.json')
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main(process.argv.slice(2))
}
