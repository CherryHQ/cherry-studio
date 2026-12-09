const { execFileSync } = require('node:child_process')

const RELEASE_NOTE_ONLY_PATHS = new Set(['electron-builder.yml', 'resources/cherry-studio/release-history.json'])
const FORBIDDEN_RELEASE_METADATA_PATHS = new Set([
  'package.json',
  'resources/builtin-agents/cherry-assistant/product-manifest.json'
])
const CONTROL_PLANE_PREFIXES = ['.github/workflows/', 'scripts/release/', 'docs/', '.agents/']
const MIGRATION_PREFIXES = ['migrations/sqlite-drizzle/', 'src/main/data/db/schemas/']

function evaluateBackportGuardrails({
  changedFiles = [],
  mergeCommits = [],
  releaseState = 'accumulating',
  sourceFiles = null,
  overrideLabels = [],
  allowReleasePrep = false
}) {
  const overrides = new Set(overrideLabels)
  const errors = []
  const warnings = []

  if (mergeCommits.length > 0) {
    errors.push(`Release PRs must not merge main or introduce merge commits (${mergeCommits.join(', ')})`)
  }

  const migrationFiles = changedFiles.filter((file) => MIGRATION_PREFIXES.some((prefix) => file.startsWith(prefix)))
  if (migrationFiles.length > 0 && !overrides.has('backport-migration-override')) {
    errors.push(
      `Database migration or schema changes are blocked on release branches (${migrationFiles.join(', ')}); add label backport-migration-override only after cross-minor upgrade verification`
    )
  }

  if (!allowReleasePrep) {
    const forbiddenMeta = changedFiles.filter((file) => FORBIDDEN_RELEASE_METADATA_PATHS.has(file))
    if (forbiddenMeta.length > 0) {
      errors.push(`Backport PRs must not modify release-managed metadata files (${forbiddenMeta.join(', ')})`)
    }

    const releaseNoteFiles = changedFiles.filter((file) => RELEASE_NOTE_ONLY_PATHS.has(file))
    if (releaseNoteFiles.length > 0 && releaseState !== 'releasing') {
      errors.push(
        `Release notes and history (${releaseNoteFiles.join(', ')}) may only be updated during Releasing state, not Accumulating state`
      )
    }
  }

  const controlPlaneFiles = changedFiles.filter((file) =>
    CONTROL_PLANE_PREFIXES.some((prefix) => file.startsWith(prefix))
  )
  if (controlPlaneFiles.length > 0 && !overrides.has('backport-override')) {
    errors.push(
      `Control-plane and documentation files belong on main (${controlPlaneFiles.join(', ')}); apply backport-override only with maintainer approval`
    )
  }

  let extraFiles = []
  if (Array.isArray(sourceFiles)) {
    const sourceSet = new Set(sourceFiles)
    extraFiles = changedFiles.filter((file) => {
      if (sourceSet.has(file)) return false
      if (releaseState === 'releasing' && RELEASE_NOTE_ONLY_PATHS.has(file)) return false
      return true
    })
    if (extraFiles.length > 0) {
      warnings.push(`Backport touches ${extraFiles.length} file(s) absent from the source PR: ${extraFiles.join(', ')}`)
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    extraFiles
  }
}

function inspectGitRange({ cwd, baseSha, headSha }) {
  const changedFiles = execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', baseSha, headSha], {
    cwd,
    encoding: 'utf8'
  })
    .split('\0')
    .filter(Boolean)

  const mergeCommits = execFileSync('git', ['rev-list', '--merges', `${baseSha}..${headSha}`], {
    cwd,
    encoding: 'utf8'
  })
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)

  return { changedFiles, mergeCommits }
}

function inspectStagedChanges({ cwd }) {
  const changedFiles = execFileSync('git', ['diff', '--cached', '--name-only', '--no-renames', '-z'], {
    cwd,
    encoding: 'utf8'
  })
    .split('\0')
    .filter(Boolean)
  return { changedFiles, mergeCommits: [] }
}

function parseArg(flag) {
  const index = process.argv.indexOf(flag)
  return index >= 0 ? process.argv[index + 1] : undefined
}

function main() {
  const mode = parseArg('--mode') || 'git'
  const baseSha = parseArg('--base')
  const headSha = parseArg('--head') || 'HEAD'
  const releaseState = parseArg('--state') || 'accumulating'
  const sourceFilesArg = parseArg('--source-files')
  const overridesArg = parseArg('--override-labels') || ''
  const allowReleasePrep = process.argv.includes('--allow-release-prep')

  const { changedFiles, mergeCommits } =
    mode === 'staged'
      ? inspectStagedChanges({ cwd: process.cwd() })
      : inspectGitRange({ cwd: process.cwd(), baseSha, headSha })

  const sourceFiles = sourceFilesArg ? JSON.parse(sourceFilesArg) : null
  const overrideLabels = overridesArg
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)

  const result = evaluateBackportGuardrails({
    changedFiles,
    mergeCommits,
    releaseState,
    sourceFiles,
    overrideLabels,
    allowReleasePrep
  })

  process.stdout.write(`${JSON.stringify(result)}\n`)
  if (!result.ok) {
    for (const error of result.errors) console.error(error)
    process.exitCode = 1
  }
}

if (require.main === module) {
  try {
    main()
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}

module.exports = {
  evaluateBackportGuardrails,
  inspectGitRange,
  inspectStagedChanges
}
