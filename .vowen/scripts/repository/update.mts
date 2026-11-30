export type UpdateCommands = string[][]
export interface UpdateStage {
  name: string
  gate: UpdateCommands
  apply: UpdateCommands
  verify: UpdateCommands
}

export function validateUpdateStages(stages: UpdateStage[]): void {
  if (!Array.isArray(stages) || stages.length === 0) {
    throw new Error(
      'Configure updateStages in .config/repository-commands.json with the repository update gates.',
    )
  }
  const names = new Set<string>()
  for (const stage of stages) {
    if (!stage.name || names.has(stage.name)) {
      throw new Error('Update stage names must be nonempty and unique')
    }
    names.add(stage.name)
    for (const phase of ['gate', 'apply', 'verify'] as const) {
      if (
        !Array.isArray(stage[phase]) ||
        !stage[phase].length ||
        stage[phase].some(
          command =>
            !Array.isArray(command) ||
            !command.length ||
            command.some(value => typeof value !== 'string' || !value),
        )
      ) {
        throw new Error(
          `Configure ${stage.name}.${phase}: updates require gates, apply commands and verification; no ungated fallback is used.`,
        )
      }
    }
  }
}

export function runUpdateStages(
  stages: UpdateStage[],
  run: (commands: UpdateCommands, label: string) => number,
  dryRun = false,
): number {
  validateUpdateStages(stages)
  // Check every category before any mutation: a missing or rejected policy must
  // not leave an earlier category partially updated merely because it ran first.
  for (const stage of stages) {
    const status = run(stage.gate, `${stage.name}: gate`)
    if (status) {
      return status
    }
  }
  if (dryRun) {
    return 0
  }
  for (const stage of stages) {
    const applied = run(stage.apply, `${stage.name}: apply`)
    if (applied) {
      return applied
    }
    const verified = run(stage.verify, `${stage.name}: verify`)
    if (verified) {
      return verified
    }
  }
  return 0
}
