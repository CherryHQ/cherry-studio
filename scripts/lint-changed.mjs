/** Lint the files that changed against a Git base instead of the whole repository. */
import { spawnSync } from 'node:child_process'
import { readdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

import { collectChangeScope } from './docsGovernance/change-scope.mjs'

// Extensions oxlint reads; anything else in the change set is skipped.
const LINT_EXTENSIONS = new Set([
  '.js',
  '.jsx',
  '.ts',
  '.tsx',
  '.mjs',
  '.cjs',
  '.mts',
  '.cts',
  '.vue',
  '.svelte',
  '.astro'
])
// macOS ARG_MAX is 1 MiB; Windows CreateProcess caps a command line at 32,767 characters, so it gets a smaller budget.
const defaultBatchBytes = () => (process.platform === 'win32' ? 16 * 1024 : 256 * 1024)

function isFile(file) {
  try {
    return statSync(file).isFile()
  } catch {
    return false
  }
}

const foldCase = (name) => name.normalize().toLowerCase()

function resolveOnDiskPath(directory, file) {
  const parts = []
  try {
    for (const part of file.split('/')) {
      const entries = readdirSync(directory)
      const key = foldCase(part)
      const entry = entries.includes(part) ? part : entries.find((entry) => foldCase(entry) === key)
      if (!entry) return null
      parts.push(entry)
      directory = join(directory, entry)
    }
  } catch {
    // A path that passed stat can still live in a directory we cannot list.
    return file
  }
  return parts.join('/')
}

export function collectLintTargets(scope) {
  const { repositoryRoot, paths } = scope
  const candidates = [...new Set([...paths.committed, ...paths.staged, ...paths.unstaged, ...paths.untracked])]
    .filter((file) => LINT_EXTENSIONS.has(extname(file).toLowerCase()))
    .filter((file) => isFile(join(repositoryRoot, file)))

  // A deleted spelling from a case-only rename can still resolve on a case-insensitive filesystem.
  const byCase = Map.groupBy(candidates, foldCase)
  const targets = [...byCase.values()].flatMap((group) =>
    group.length > 1 ? group.map((file) => resolveOnDiskPath(repositoryRoot, file)) : group
  )
  return [...new Set(targets.filter((file) => file !== null))].sort()
}

export function splitBatches(files, maxBytes = defaultBatchBytes()) {
  if (files.length === 0) return []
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

function run(args, cwd) {
  // Inherited stdio: output streams natively, so nothing here can drop, buffer, or misread a diagnostic.
  const result = spawnSync(process.execPath, args, { cwd, stdio: 'inherit' })
  if (result.error) throw new Error(`cannot run ${args[0]}: ${result.error.message}`)
  return { status: result.status ?? 1 }
}

// Both tools run through the Node that runs this script, so no platform needs a `.cmd` shim or a shell.
export function resolveTools() {
  const require = createRequire(import.meta.url)
  const oxlint = join(dirname(require.resolve('oxlint/package.json')), 'bin', 'oxlint')
  const tsx = require.resolve('tsx/cli')
  return {
    oxlint: (args, cwd) => run([oxlint, ...args], cwd),
    // Same command as `check:case-collisions`: a whole-tree check that takes about a second.
    caseCollisions: (cwd) =>
      run([tsx, join(dirname(fileURLToPath(import.meta.url)), 'check-case-sensitive-collisions.ts')], cwd)
  }
}

export function runLintChanged(args, cwd = process.cwd(), tools = resolveTools()) {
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
  // Targets are repository-root relative, so both tools run from there even when the caller is in a subdirectory.
  const batches = splitBatches(targets)
  for (const batch of batches) {
    // `--` keeps a path that starts with `-` from becoming an oxlint option; the unmatched-pattern flag makes a
    // batch that Oxlint's ignore patterns exclude entirely a clean exit instead of an error, with no output parsing.
    result.oxlint = tools.oxlint(
      ['--deny-warnings', '--no-error-on-unmatched-pattern', '--', ...batch],
      scope.repositoryRoot
    ).status
    if (result.oxlint !== 0) break
  }
  result.summary = `lint:changed: ${targets.length} file(s) against ${values.base} in ${batches.length} oxlint batch(es)`
  if (result.oxlint !== 0) return result
  result.caseCollisions = tools.caseCollisions(scope.repositoryRoot).status
  return result
}

export function lintChangedMain(args, cwd = process.cwd(), tools = resolveTools()) {
  const result = runLintChanged(args, cwd, tools)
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
