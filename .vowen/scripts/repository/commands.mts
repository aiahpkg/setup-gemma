import {
  scopedFiles,
  toolCommands,
  parseScope,
  type FileTool,
} from './scope.mts'
import { releaseChecks } from './checks.mts'
import { scriptAliasProblems } from './aliases.mts'
import { runUpdateStages, type UpdateStage } from './update.mts'
import { spawnSync } from 'node:child_process'
import { globSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export type Recipe = string[][]
export interface CommandConfig {
  updateStages?: UpdateStage[]
  fileTools?: { lint: FileTool[]; format: FileTool[] }
  tasks: Record<string, Recipe>
  testPatterns: string[]
  fuzzPatterns: string[]
}

export function packageManagerCommand(
  args: string[],
  env = process.env,
): string[] {
  const entry = env.npm_execpath
  if (entry && /\.[cm]?js$/i.test(entry)) {
    return [process.execPath, entry, ...args]
  }
  return [entry || 'pnpm', ...args]
}

export function discoverTests(
  root: string,
  patterns: string[],
  label: string,
): string[] {
  const files = [
    ...globSync(patterns, {
      cwd: root,
      exclude: ['node_modules/**', 'dist/**', '.git/**'],
    }),
  ].toSorted()
  if (!files.length) {
    throw new Error(
      `No ${label} tests found. Add tests matching ${patterns.join(', ')} or configure .config/repository-commands.json.`,
    )
  }
  return files
}

export function execute(command: string[], root: string): number {
  const result = spawnSync(command[0]!, command.slice(1), {
    cwd: root,
    stdio: 'inherit',
  })
  if (result.error) {
    throw new Error(
      `Cannot run ${command[0]}. Install the pinned repository tools with pnpm install.`,
      { cause: result.error },
    )
  }
  return result.status ?? 1
}

export function coveragePlan(
  root: string,
  run: string,
  platform = process.platform,
  arch = process.arch,
) {
  return {
    receipts: [
      resolve(
        root,
        '.cache/coverage',
        `${platform}-${arch}`,
        run,
        'all/1/receipt.json',
      ),
    ],
    expected: [`${run}/all/1`],
  }
}

export function runCoverage(root: string, runCommand = execute): number {
  const run = `local-${Date.now()}-${process.pid}`
  const manager = [
    process.execPath,
    fileURLToPath(import.meta.url),
    'coverage:run',
  ]
  const collected = runCommand(
    [
      process.execPath,
      '.config/coverage/collect.mts',
      `--run=${run}`,
      '--suite=all',
      '--',
      ...manager,
    ],
    root,
  )
  mkdirSync(resolve(root, '.cache/coverage'), { recursive: true })
  const plan = resolve(root, '.cache/coverage', `${run}-plan.json`)
  writeFileSync(plan, JSON.stringify(coveragePlan(root, run)) + '\n')
  const gated = runCommand(
    [process.execPath, '.config/coverage/gate.mts', plan],
    root,
  )
  return collected || gated
}

export function runTask(
  name: string,
  args: string[],
  root: string,
  config: CommandConfig,
  runCommand = execute,
): number {
  if (
    config.fileTools &&
    ['lint', 'lint:fix', 'format', 'format:check'].includes(name)
  ) {
    return runScopedTask(name, args, root, config, runCommand)
  }
  if (name === 'check' || name === 'fix') {
    return runUmbrella(name, args, root, config, runCommand)
  }
  if (
    (name === 'check:publish' || name === 'check:release') &&
    !config.tasks[name]
  ) {
    if (args.length) {
      throw new Error(`${name} does not accept mutation flags`)
    }
    const errors = releaseChecks(
      root,
      name === 'check:publish' ? 'publish' : 'release',
    )
    for (const error of errors) {
      console.error(error)
    }
    return errors.length ? 1 : 0
  }
  return runCoreTask(name, args, root, config, runCommand)
}

export function runCoreTask(
  name: string,
  args: string[],
  root: string,
  config: CommandConfig,
  runCommand = execute,
): number {
  if (name === 'update') {
    if (args.some(arg => arg !== '--dry-run')) {
      throw new Error(
        'update accepts only --dry-run; gate bypasses must be configured through the existing policy tooling.',
      )
    }
    return runUpdateStages(
      config.updateStages ?? [],
      (commands, label) => {
        console.log(label)
        return runRecipe(
          label,
          [],
          root,
          { ...config, tasks: { [label]: commands } },
          runCommand,
        )
      },
      args.includes('--dry-run'),
    )
  }
  if (name === 'coverage:run') {
    return runCoverageSuites(root, runCommand)
  }
  if (name === 'coverage') {
    if (args.length) {
      throw new Error(
        'coverage runs the complete check suite; configure suites in the repository coverage setup.',
      )
    }
    return runCoverage(root, runCommand)
  }
  if (name === 'test' || name === 'fuzz') {
    const patterns = name === 'test' ? config.testPatterns : config.fuzzPatterns
    if (!config.tasks[name]) {
      return runCommand(
        [
          process.execPath,
          '--test',
          ...args,
          ...discoverTests(root, patterns, name),
        ],
        root,
      )
    }
  }
  return runRecipe(name, args, root, config, runCommand)
}

export function main(
  args = process.argv.slice(2),
  root = process.cwd(),
): number {
  const config: CommandConfig = JSON.parse(
    readFileSync(resolve(root, '.config/repository-commands.json'), 'utf8'),
  )
  const [name = 'check', ...rest] = args
  return runTask(name, rest, root, config)
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    process.exitCode = main()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}

export function runCoverageSuites(root: string, runCommand = execute): number {
  const { scripts = {} } = JSON.parse(
    readFileSync(resolve(root, 'package.json'), 'utf8'),
  )
  for (const script of ['check', 'test:integration', 'test:e2e']) {
    if (script !== 'check' && !scripts[script]) {
      continue
    }
    const code = runCommand(packageManagerCommand(['run', script]), root)
    if (code) {
      return code
    }
  }
  return 0
}

export function runRecipe(
  name: string,
  args: string[],
  root: string,
  config: CommandConfig,
  runCommand = execute,
): number {
  const recipe = config.tasks[name]
  if (!recipe?.length) {
    throw new Error(`Unknown or unconfigured repository task: ${name}`)
  }
  if (args.length && recipe.length !== 1) {
    throw new Error(
      `${name} runs multiple commands and does not accept forwarded arguments`,
    )
  }
  for (const command of recipe) {
    if (
      !Array.isArray(command) ||
      command.length === 0 ||
      command.some(value => typeof value !== 'string')
    ) {
      throw new Error(`Invalid command recipe: ${name}`)
    }
    const expanded =
      command[0] === 'pnpm'
        ? packageManagerCommand(command.slice(1))
        : command[0] === 'node'
          ? [process.execPath, ...command.slice(1)]
          : command
    const code = runCommand([...expanded, ...args], root)
    if (code) {
      return code
    }
  }
  return 0
}

export function runScopedTask(
  name: string,
  args: string[],
  root: string,
  config: CommandConfig,
  runCommand = execute,
): number {
  const kind = name.startsWith('lint') ? 'lint' : 'format'
  const files = scopedFiles(root, args)
  const commands = toolCommands(
    files,
    config.fileTools![kind],
    name === 'lint:fix' || name === 'format',
  )
  if (!commands.length) {
    console.log('No matching files in this scope.')
    return 0
  }
  return runRecipe(
    name,
    [],
    root,
    { ...config, tasks: { [name]: commands } },
    runCommand,
  )
}

export function assertNoScriptAliases(root: string): void {
  const manifest = JSON.parse(
    readFileSync(resolve(root, 'package.json'), 'utf8'),
  ) as { scripts?: Record<string, unknown> }
  const problems = scriptAliasProblems(manifest.scripts ?? {})
  if (problems.length) {
    throw new Error(
      `Package scripts contain forwarding aliases: ${problems.join('; ')}`,
    )
  }
}

export function runUmbrella(
  name: string,
  args: string[],
  root: string,
  config: CommandConfig,
  runCommand = execute,
): number {
  parseScope(args)
  if (name === 'check') assertNoScriptAliases(root)
  const scope = args.length ? args : process.env.CI ? ['--all'] : []
  const recipe = config.tasks[name]
  if (!recipe?.length) {
    throw new Error(`Unknown or unconfigured repository task: ${name}`)
  }
  for (const command of recipe) {
    const scoped =
      command[0] === 'pnpm' &&
      command[1] === 'run' &&
      ['lint', 'lint:fix', 'format', 'format:check'].includes(command[2]!)
    const code = runRecipe(
      name,
      [],
      root,
      {
        ...config,
        tasks: { [name]: [[...command, ...(scoped ? scope : [])]] },
      },
      runCommand,
    )
    if (code) {
      return code
    }
  }
  return 0
}
