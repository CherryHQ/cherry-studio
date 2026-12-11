import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

interface KnipSymbolIssue {
  name: string
  line?: number
  col?: number
}

interface KnipFileIssue {
  file: string
  files?: KnipSymbolIssue[]
  exports?: KnipSymbolIssue[]
  types?: KnipSymbolIssue[]
  nsExports?: KnipSymbolIssue[]
  nsTypes?: KnipSymbolIssue[]
}

interface KnipJsonReport {
  files?: string[]
  issues?: KnipFileIssue[]
}

interface SymbolEntry {
  file: string
  name: string
  line?: number
}

interface BucketData {
  files: string[]
  exports: SymbolEntry[]
  types: SymbolEntry[]
  nsExports: SymbolEntry[]
  nsTypes: SymbolEntry[]
}

interface CliOptions {
  json: boolean
  verbose: boolean
  check: boolean
  knipArgs: string[]
}

const SYMBOL_PREVIEW_LIMIT = 30
const KNIP_MAX_BUFFER = 64 * 1024 * 1024

function parseArgs(argv: readonly string[]): CliOptions {
  const knipArgs: string[] = []
  let json = false
  let verbose = false
  let check = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--') {
      continue
    }
    if (arg === '--json') {
      json = true
      continue
    }
    if (arg === '--verbose') {
      verbose = true
      continue
    }
    if (arg === '--check') {
      check = true
      continue
    }
    if ((arg === '--workspace' || arg === '-W') && i + 1 < argv.length) {
      knipArgs.push(arg, argv[i + 1])
      i += 1
      continue
    }
    if (arg.startsWith('--workspace=')) {
      knipArgs.push(arg)
      continue
    }
    throw new Error(`Unsupported argument: ${arg}. Supported flags: --workspace <dir>, --json, --verbose, --check`)
  }

  return { json, verbose, check, knipArgs }
}

function parseKnipStdout(stdout: string): KnipJsonReport {
  // rolldown-plugin-dts logs "Emit types with TypeScript Go" to stdout before Knip emits JSON.
  const jsonStart = stdout.indexOf('{')
  if (jsonStart < 0) {
    throw new Error(`Knip produced no JSON payload. Raw stdout:\n${stdout.slice(0, 500)}`)
  }
  return JSON.parse(stdout.slice(jsonStart)) as KnipJsonReport
}

const require = createRequire(import.meta.url)

function findPackageJsonUp(startDir: string): string {
  let dir = startDir
  while (true) {
    const candidate = resolve(dir, 'package.json')
    if (existsSync(candidate)) {
      return candidate
    }
    const parent = dirname(dir)
    if (parent === dir) {
      throw new Error(`Could not locate knip package.json from ${startDir}`)
    }
    dir = parent
  }
}

function resolveKnipBinPath(): string {
  const pkgJsonPath = findPackageJsonUp(dirname(require.resolve('knip')))
  const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as {
    bin?: string | Record<string, string>
  }
  const binRelPath = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.knip
  if (!binRelPath) {
    throw new Error(`Could not resolve knip binary entry from ${pkgJsonPath}`)
  }
  return resolve(dirname(pkgJsonPath), binRelPath)
}

export function resolveKnipSpawn(
  production: boolean,
  extraArgs: readonly string[],
  env: NodeJS.ProcessEnv = process.env
): { command: string; args: string[] } {
  const knipArgs = ['--reporter', 'json', ...(production ? ['--production'] : []), ...extraArgs]
  const executable = env.npm_execpath?.trim()
  if (executable && /\.[cm]?js$/i.test(executable)) {
    return {
      command: process.execPath,
      args: [executable, 'exec', 'knip', ...knipArgs]
    }
  }
  return {
    command: process.execPath,
    args: [resolveKnipBinPath(), ...knipArgs]
  }
}

function runKnip(production: boolean, extraArgs: readonly string[]): KnipJsonReport {
  const { command, args } = resolveKnipSpawn(production, extraArgs)
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    maxBuffer: KNIP_MAX_BUFFER
  })

  if (result.error) {
    throw result.error
  }

  const exitCode = result.status ?? 1
  if (exitCode !== 0 && exitCode !== 1) {
    throw new Error(`knip ${production ? '--production ' : ''}failed with exit code ${exitCode}:\n${result.stderr}`)
  }

  try {
    return parseKnipStdout(result.stdout)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Failed to parse knip JSON output: ${message}\nStderr:\n${result.stderr}`)
  }
}

function extractBucket(report: KnipJsonReport): BucketData {
  const files = new Set<string>(report.files ?? [])
  const exportsList: SymbolEntry[] = []
  const typesList: SymbolEntry[] = []
  const nsExportsList: SymbolEntry[] = []
  const nsTypesList: SymbolEntry[] = []

  for (const issue of report.issues ?? []) {
    if (issue.files && issue.files.length > 0) {
      files.add(issue.file)
    }
    for (const item of issue.exports ?? []) {
      exportsList.push({ file: issue.file, name: item.name, line: item.line })
    }
    for (const item of issue.types ?? []) {
      typesList.push({ file: issue.file, name: item.name, line: item.line })
    }
    for (const item of issue.nsExports ?? []) {
      nsExportsList.push({ file: issue.file, name: item.name, line: item.line })
    }
    for (const item of issue.nsTypes ?? []) {
      nsTypesList.push({ file: issue.file, name: item.name, line: item.line })
    }
  }

  return {
    files: [...files].sort(),
    exports: exportsList,
    types: typesList,
    nsExports: nsExportsList,
    nsTypes: nsTypesList
  }
}

function symbolKey(entry: SymbolEntry): string {
  return `${entry.file}::${entry.name}`
}

function diffSymbols(
  prodSymbols: readonly SymbolEntry[],
  defaultSymbols: readonly SymbolEntry[],
  testOnlyFiles: ReadonlySet<string>
): SymbolEntry[] {
  const defaultKeys = new Set(defaultSymbols.map(symbolKey))
  // Skip symbols inside files already reported as whole test-only files to avoid double counting.
  return prodSymbols.filter((entry) => !testOnlyFiles.has(entry.file) && !defaultKeys.has(symbolKey(entry)))
}

function scopeOf(filePath: string): string {
  const parts = filePath.split('/')
  if (parts[0] === 'packages' || parts[0] === 'native') {
    return parts.slice(0, 2).join('/')
  }
  if (parts[0] === 'src') {
    return parts.slice(0, 2).join('/')
  }
  return parts[0] || 'root'
}

function groupByScope<T>(items: readonly T[], getFile: (item: T) => string): Array<[string, T[]]> {
  const groups = new Map<string, T[]>()
  for (const item of items) {
    const scope = scopeOf(getFile(item))
    const list = groups.get(scope)
    if (list) list.push(item)
    else groups.set(scope, [item])
  }
  return [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))
}

function printFileSection(title: string, files: readonly string[]): void {
  console.log(`\n### ${title} (${files.length})`)
  if (files.length === 0) {
    console.log('  (none)')
    return
  }
  for (const [scope, scopedFiles] of groupByScope(files, (file) => file)) {
    console.log(`  [${scope}] (${scopedFiles.length})`)
    for (const file of scopedFiles) {
      console.log(`    - ${file}`)
    }
  }
}

function printSymbolSection(title: string, symbols: readonly SymbolEntry[], verbose: boolean): void {
  console.log(`\n### ${title} (${symbols.length})`)
  if (symbols.length === 0) {
    console.log('  (none)')
    return
  }
  const byScope = groupByScope(symbols, (entry) => entry.file)
  for (const [scope, scopedSymbols] of byScope) {
    console.log(`  [${scope}] (${scopedSymbols.length})`)
    const display = verbose ? scopedSymbols : scopedSymbols.slice(0, SYMBOL_PREVIEW_LIMIT)
    for (const entry of display) {
      const location = entry.line !== undefined ? `:${entry.line}` : ''
      console.log(`    - ${entry.file}${location} -> ${entry.name}`)
    }
    if (!verbose && scopedSymbols.length > SYMBOL_PREVIEW_LIMIT) {
      console.log(`    ... and ${scopedSymbols.length - SYMBOL_PREVIEW_LIMIT} more (pass --verbose to list all)`)
    }
  }
}

function countBucketIssues(bucket: BucketData): number {
  return (
    bucket.files.length + bucket.exports.length + bucket.types.length + bucket.nsExports.length + bucket.nsTypes.length
  )
}

function appendGitHubStepSummary(unimported: BucketData, testOnly: BucketData): void {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY
  if (!summaryPath) return

  const lines = [
    '## Knip Dead Code Check',
    '',
    '| Category | CI Gate | Files | Exports | Types | Namespace Exports | Namespace Types |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: |',
    `| Unimported (完全无导入) | Blocking | ${unimported.files.length} | ${unimported.exports.length} | ${unimported.types.length} | ${unimported.nsExports.length} | ${unimported.nsTypes.length} |`,
    `| Test-only (仅测试导入) | Files: Blocking / Symbols: Report-only | ${testOnly.files.length} | ${testOnly.exports.length} | ${testOnly.types.length} | ${testOnly.nsExports.length} | ${testOnly.nsTypes.length} |`,
    ''
  ]
  appendFileSync(summaryPath, `${lines.join('\n')}\n`)
}

function main(): void {
  const options = parseArgs(process.argv.slice(2))
  const defaultBucket = extractBucket(runKnip(false, options.knipArgs))
  const prodBucket = extractBucket(runKnip(true, options.knipArgs))

  const defaultFileSet = new Set(defaultBucket.files)
  const testOnlyFiles = prodBucket.files.filter((file) => !defaultFileSet.has(file))
  const testOnlyFileSet = new Set(testOnlyFiles)

  const testOnlyBucket: BucketData = {
    files: testOnlyFiles,
    exports: diffSymbols(prodBucket.exports, defaultBucket.exports, testOnlyFileSet),
    types: diffSymbols(prodBucket.types, defaultBucket.types, testOnlyFileSet),
    nsExports: diffSymbols(prodBucket.nsExports, defaultBucket.nsExports, testOnlyFileSet),
    nsTypes: diffSymbols(prodBucket.nsTypes, defaultBucket.nsTypes, testOnlyFileSet)
  }

  appendGitHubStepSummary(defaultBucket, testOnlyBucket)

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          summary: {
            unimported: {
              files: defaultBucket.files.length,
              exports: defaultBucket.exports.length,
              types: defaultBucket.types.length,
              nsExports: defaultBucket.nsExports.length,
              nsTypes: defaultBucket.nsTypes.length
            },
            testOnly: {
              files: testOnlyBucket.files.length,
              exports: testOnlyBucket.exports.length,
              types: testOnlyBucket.types.length,
              nsExports: testOnlyBucket.nsExports.length,
              nsTypes: testOnlyBucket.nsTypes.length
            }
          },
          unimported: defaultBucket,
          testOnly: testOnlyBucket
        },
        null,
        2
      )
    )
  } else {
    console.log('=== Knip Dead Code Summary ===')
    console.log(
      `完全无导入 (unimported): files=${defaultBucket.files.length}, exports=${defaultBucket.exports.length}, types=${defaultBucket.types.length}, nsExports=${defaultBucket.nsExports.length}, nsTypes=${defaultBucket.nsTypes.length}`
    )
    console.log(
      `仅测试导入 (test-only):  files=${testOnlyBucket.files.length}, exports=${testOnlyBucket.exports.length}, types=${testOnlyBucket.types.length}, nsExports=${testOnlyBucket.nsExports.length}, nsTypes=${testOnlyBucket.nsTypes.length}`
    )

    printFileSection('完全无导入文件 (Unimported files)', defaultBucket.files)
    printFileSection('仅测试导入文件 (Test-only files)', testOnlyBucket.files)
    printSymbolSection('完全无导入导出 (Unimported exports)', defaultBucket.exports, options.verbose)
    printSymbolSection('完全无导入类型 (Unimported types)', defaultBucket.types, options.verbose)
    printSymbolSection('仅测试导入导出 (Test-only exports)', testOnlyBucket.exports, options.verbose)
    printSymbolSection('仅测试导入类型 (Test-only types)', testOnlyBucket.types, options.verbose)
  }

  if (options.check) {
    const unimportedCount = countBucketIssues(defaultBucket)
    const testOnlyFileCount = testOnlyBucket.files.length
    const blockingTotal = unimportedCount + testOnlyFileCount
    if (blockingTotal > 0) {
      console.error(
        `Dead code check failed: found ${blockingTotal} blocking issue(s) (unimported=${unimportedCount}, test-only files=${testOnlyFileCount}).`
      )
      process.exit(1)
    }
  }
}

if (typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main()
}
