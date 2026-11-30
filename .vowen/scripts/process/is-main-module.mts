/**
 * @file Entrypoint detection for vowen scripts. The naive
 *   `import.meta.url === file://argv[1]` comparison is symlink-fragile:
 *   Node resolves the REAL path for a module's `import.meta.url` while
 *   `process.argv[1]` keeps the path as invoked, so a script spawned via a
 *   symlinked location (macOS `/var` → `/private/var`, the shape every
 *   mkdtemp-based integration test hits) never matches and `main()` silently
 *   does not run. Compare realpaths on both sides instead.
 *   V8 startup-snapshot guard: when a vowen script is bundled into the
 *   snapshot dispatch pack (e.g. `ai-balancer/probe.mts` is imported by the
 *   `ai-balancer-proxy-start` hook), `node --build-snapshot <bundle.cjs>`
 *   sets `process.argv[1]` to the bundle path. A bundled module's
 *   `import.meta.url` is rewritten to `pathToFileURL(__filename).href`, which
 *   also resolves to the bundle path, so `isMainModule` returns true and
 *   `runMain(main)` fires at module-eval — calling `probeHealth()` which
 *   loads `node:http`, creating `HTTPParser` and `net.Vowen` native handles
 *   V8 refuses to serialize (`CheckGlobalAndEternalHandles` fatal). The
 *   guard mirrors `isGuardRunContext` in `guard.mts`: a snapshot BUILD pass
 *   is never a run context for a standalone script.
 */

import { realpathSync } from 'node:fs'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import v8 from 'node:v8'

/**
 * True when the module at `importMetaUrl` is the process entrypoint.
 * `entryPath` defaults to `process.argv[1]`; injectable for tests.
 *
 * Returns false during a V8 `--build-snapshot` pass: a bundled script's
 * `import.meta.url` and `process.argv[1]` both resolve to the bundle file,
 * so the entrypoint test would hold and `runMain` would execute `main()` at
 * module-eval — loading `node:http` (native `HTTPParser` / `Vowen` handles
 * V8 refuses to serialize) and aborting `CheckGlobalAndEternalHandles`. A
 * deserialized process sees the real entrypoint comparison.
 */
export function isMainModule(
  importMetaUrl: string,
  entryPath?: string | undefined,
): boolean {
  if (v8.startupSnapshot.isBuildingSnapshot()) {
    return false
  }
  const entry = entryPath ?? process.argv[1]
  if (!entry) {
    return false
  }
  try {
    return realpathSync(fileURLToPath(importMetaUrl)) === realpathSync(entry)
  } catch {
    return false
  }
}
