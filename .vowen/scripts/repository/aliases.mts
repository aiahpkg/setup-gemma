/**
 * Reject alternate names that only forward to another package command.
 */
export function scriptAliasProblems(
  scripts: Record<string, unknown>,
): string[] {
  const lifecycle = new Set([
    'preinstall',
    'install',
    'postinstall',
    'prepare',
    'prepublish',
    'prepublishOnly',
    'prepack',
    'postpack',
    'publish',
    'postpublish',
    'dependencies',
  ])
  const pnpmCommands = new Set([
    'add',
    'approve-builds',
    'audit',
    'bin',
    'config',
    'create',
    'deploy',
    'dedupe',
    'dlx',
    'doctor',
    'env',
    'exec',
    'fetch',
    'help',
    'import',
    'init',
    'install',
    'install-test',
    'link',
    'list',
    'outdated',
    'pack',
    'patch',
    'patch-commit',
    'prune',
    'publish',
    'rebuild',
    'remove',
    'root',
    'run',
    'server',
    'setup',
    'store',
    'uninstall',
    'update',
    'up',
    'why',
  ])
  const directScriptShortcuts = new Set(['start', 'stop', 'restart', 'test'])

  return Object.entries(scripts).flatMap(([name, command]) => {
    if (typeof command !== 'string' || lifecycle.has(name)) return []
    // npm/pnpm automatically call pre/post hooks around their named script.
    if (
      /^(pre|post)/.test(name) &&
      Object.hasOwn(scripts, name.replace(/^(pre|post)/, ''))
    )
      return []

    const pureCommand = command.trim()
    const explicit = /^(?:pnpm|npm)\s+(?:run|run-script)\s+([\w:.-]+)$/.exec(
      pureCommand,
    )
    const shorthand = /^(pnpm|npm)\s+([\w:.-]+)$/.exec(pureCommand)
    const target =
      explicit?.[1] ??
      (shorthand &&
      ((shorthand[1] === 'pnpm' &&
        !pnpmCommands.has(shorthand[2]!) &&
        Object.hasOwn(scripts, shorthand[2]!)) ||
        (shorthand[1] === 'npm' &&
          directScriptShortcuts.has(shorthand[2]!) &&
          Object.hasOwn(scripts, shorthand[2]!)))
        ? shorthand[2]
        : undefined)
    if (!target || !Object.hasOwn(scripts, target)) return []
    return [
      `${name} only aliases ${target}; remove ${name} and update its callers`,
    ]
  })
}
