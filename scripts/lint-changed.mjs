/** Lint the files that changed against a Git base instead of the whole repository. */
import { spawnSync } from 'node:child_process'
import { statSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

import { collectChangeScope } from './docsGovernance/change-scope.mjs'

// Extensions oxlint reads; anything else in the change set is skipped.
const LINT_EXTENSIONS = new Set(['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.mts', '.cts'])
// macOS ARG_MAX is 1 MiB, so every oxlint invocation stays comfortably below it.
const MAX_BATCH_BYTES = 256 * 1024

function isFile(file) {
  try {
    return statSync(file).isFile()
  } catch {
    return false
  }
}

export function collectLintTargets(scope) {
  const { repositoryRoot, paths } = scope
  const changed = [...new Set([...paths.committed, ...paths.staged, ...paths.unstaged, ...paths.untracked])]
  return changed
    .filter((file) => LINT_EXTENSIONS.has(extname(file).toLowerCase()))
    .filter((file) => isFile(join(repositoryRoot, file)))
    .sort()
}

export function splitBatches(files, maxBytes = MAX_BATCH_BYTES) {
  const batches = [[]]
  let bytes = 0
  for (const file of files) {
    const size = Buffer.byteLength(file) + 1
    if (batches.at(-1).length > 0 && bytes + size > maxBytes) {
      batches.push([])
      bytes = 0
    }
    batches.at(-1).push(file)
    bytes += size
  }
  return batches
}

function run(command, args, cwd) {
  const result = spawnSync(command, args, {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    shell: process.platform === 'win32'
  })
  if (result.error) throw new Error(`cannot run ${command}: ${result.error.message}`)
  if (result.stdout) process.stdout.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)
  return { status: result.status ?? 1, output: `${result.stdout ?? ''}${result.stderr ?? ''}` }
}

// oxlint exits 1 with this line first when every path of a batch is excluded by its ignore patterns; nothing was linted, so it is not a failure.
// Only the first non-empty line counts: a diagnostic may echo a source line that contains this text.
const NOTHING_TO_LINT = 'No files found to lint. Please check your paths and ignore patterns.'

export function reportsNothingToLint(output) {
  return (
    output
      .split(/\r?\n/u)
      .find((line) => line.trim() !== '')
      ?.trim() === NOTHING_TO_LINT
  )
}

export function runLintChanged(args, cwd = process.cwd()) {
  const { values } = parseArgs({
    args,
    allowPositionals: false,
    strict: true,
    options: {
      base: { type: 'string' },
      head: { type: 'string', default: 'HEAD' }
    }
  })
  if (!values.base) throw new Error('missing required --base <ref>')
  const scope = collectChangeScope({ base: values.base, head: values.head }, cwd)
  const targets = collectLintTargets(scope)
  const result = { base: values.base, targets, oxlint: 0, caseCollisions: 0, summary: '' }
  if (targets.length === 0) {
    result.summary = `lint:changed: no lintable files changed against ${values.base}`
    return result
  }

  // oxlint with no path argument lints the whole repository (about 4 GB with type-aware rules), which is the run this script exists to avoid.
  // Targets are repository-root relative, so oxlint and pnpm run from there even when the caller is in a subdirectory.
  const batches = splitBatches(targets)
  let skipped = 0
  for (const batch of batches) {
    const { status, output } = run('oxlint', ['--deny-warnings', ...batch], scope.repositoryRoot)
    if (status !== 0 && reportsNothingToLint(output)) {
      skipped += 1
      continue
    }
    result.oxlint = status
    if (status !== 0) break
  }
  result.summary =
    `lint:changed: ${targets.length} file(s) against ${values.base} in ${batches.length} oxlint batch(es)` +
    (skipped > 0 ? `, ${skipped} skipped as ignored` : '')
  if (result.oxlint !== 0) return result
  // Same pairing as `pnpm lint`: case collisions are a whole-tree check, but it takes about a second.
  result.caseCollisions = run('pnpm', ['run', 'check:case-collisions'], scope.repositoryRoot).status
  return result
}

export function lintChangedMain(args, cwd = process.cwd()) {
  const result = runLintChanged(args, cwd)
  process.stdout.write(`${result.summary}\n`)
  return result.oxlint || result.caseCollisions
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = lintChangedMain(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`lint:changed: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
