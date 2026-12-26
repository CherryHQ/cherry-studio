/**
 * Repeatable UI duplication and boundary audit script for #30295.
 *
 * Scans non-test source files under `src/renderer/` against `packages/ui/package.json`
 * exports and reports reproducible counts for raw controls, undeclared subpath imports,
 * direct Radix imports, legacy modals/selectors, local settings primitives, overlay
 * class overrides, and ad-hoc z-index / typography recipes.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export interface MetricSummary {
  occurrences: number
  files: number
  fileList: string[]
}

export interface UiDuplicationReport {
  scannedFiles: number
  declaredUiExports: string[]
  metrics: {
    rawButtonElements: MetricSummary
    directRadixImports: MetricSummary
    undeclaredUiSubpathImports: MetricSummary
    popupConfirmCalls: MetricSummary
    providerSettingsClassNamesImports: MetricSummary
    providerSettingsPrimitivesImports: MetricSummary
    usageSettingsPrimitivesImports: MetricSummary
    settingsPrimitivesImports: MetricSummary
    localSettingDividerImports: MetricSummary
    dialogContentClassOverrides: MetricSummary
    popoverContentClassOverrides: MetricSummary
    dropdownMenuContentClassOverrides: MetricSummary
    selectContentClassOverrides: MetricSummary
    manualHighZIndexHacks: MetricSummary
    arbitrarySmallTextClasses: MetricSummary
    legacySelectorComposites: MetricSummary
  }
}

export type MetricKey = keyof UiDuplicationReport['metrics']

export interface MetricComparison {
  metric: MetricKey
  baselineOccurrences: number
  currentOccurrences: number
  deltaOccurrences: number
  baselineFiles: number
  currentFiles: number
  deltaFiles: number
}

export interface SourceFileInput {
  relativePath: string
  content: string
}

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.css'])
const EXCLUDED_PATH_SEGMENTS = ['/__tests__/', '/__mocks__/', '.test.', '.spec.', '.stories.', '.bench.']

const UI_IMPORT_PATTERN = /['"]@cherrystudio\/ui\/([^'"]+)['"]/g
const RADIX_IMPORT_PATTERN = /['"]@radix-ui\/[^'"]+['"]/g
const RAW_BUTTON_PATTERN = /<button(?=[\s/>])/g
const POPUP_CONFIRM_PATTERN = /\bpopup\.confirm\s*\(/g
const PROVIDER_CLASSNAMES_PATTERN = /['"][^'"]*ProviderSettings\/primitives\/classNames['"]/g
const RELATIVE_PROVIDER_CLASSNAMES_PATTERN = /['"]\.\/classNames['"]/g
const PROVIDER_PRIMITIVES_PATTERN = /['"][^'"]*\/ProviderSettingsPrimitives['"]/g
const USAGE_PRIMITIVES_PATTERN = /['"][^'"]*\/UsageSettingsPrimitives['"]/g
const SETTINGS_PRIMITIVES_PATTERN = /['"][^'"]*\/SettingsPrimitives['"]/g
const SETTING_DIVIDER_PATTERN = /\bSettingDivider\b/g
const MANUAL_HIGH_ZINDEX_PATTERN = /\bz-(?:10000|\[10\d{3,}\])/g
const ARBITRARY_SMALL_TEXT_PATTERN = /\btext-\[(?:11|13)px\]/g
const LEGACY_SELECTOR_COMPOSITES_PATTERN = /\b(?:SelectDropdown|CompositeInput)\b/g

function makeOverlayOverridePattern(componentName: string): RegExp {
  return new RegExp(`<${componentName}\\b[^>]*\\bclassName\\s*=`, 'gs')
}

const DIALOG_OVERRIDE_PATTERN = makeOverlayOverridePattern('DialogContent')
const POPOVER_OVERRIDE_PATTERN = makeOverlayOverridePattern('PopoverContent')
const DROPDOWN_OVERRIDE_PATTERN = makeOverlayOverridePattern('DropdownMenuContent')
const SELECT_OVERRIDE_PATTERN = makeOverlayOverridePattern('SelectContent')

export function isAuditedSourcePath(relativePath: string): boolean {
  const normalized = relativePath.replaceAll('\\', '/')
  const ext = path.posix.extname(normalized).toLowerCase()
  if (!SOURCE_EXTENSIONS.has(ext)) return false
  return !EXCLUDED_PATH_SEGMENTS.some((segment) => normalized.includes(segment))
}

export function collectDeclaredUiSubpaths(uiPackageJson: { exports?: Record<string, unknown> }): string[] {
  const exportsField = uiPackageJson.exports ?? {}
  return Object.keys(exportsField)
    .filter((key) => key.startsWith('./'))
    .map((key) => key.slice(2))
    .sort()
}

export function isDeclaredUiSubpath(subpath: string, declaredSubpaths: readonly string[]): boolean {
  for (const declared of declaredSubpaths) {
    if (declared === subpath) return true
    if (declared.includes('*')) {
      const [prefix, suffix = ''] = declared.split('*')
      if (subpath.startsWith(prefix) && subpath.endsWith(suffix)) return true
    }
  }
  return false
}

function countMatches(content: string, pattern: RegExp): number {
  const regex = new RegExp(pattern.source, pattern.flags)
  let count = 0
  while (regex.exec(content) !== null) count += 1
  return count
}

function countUndeclaredUiSubpaths(content: string, declaredSubpaths: readonly string[]): number {
  const regex = new RegExp(UI_IMPORT_PATTERN.source, UI_IMPORT_PATTERN.flags)
  let count = 0
  let match: RegExpExecArray | null = regex.exec(content)
  while (match !== null) {
    const subpath = match[1]
    if (!isDeclaredUiSubpath(subpath, declaredSubpaths)) count += 1
    match = regex.exec(content)
  }
  return count
}

function createEmptyMetric(): MetricSummary {
  return { occurrences: 0, files: 0, fileList: [] }
}

function recordMetric(target: MetricSummary, relativePath: string, count: number): void {
  if (count <= 0) return
  target.occurrences += count
  target.files += 1
  target.fileList.push(relativePath)
}

export function analyzeSources(
  files: readonly SourceFileInput[],
  declaredUiExports: readonly string[]
): UiDuplicationReport {
  const metrics: UiDuplicationReport['metrics'] = {
    rawButtonElements: createEmptyMetric(),
    directRadixImports: createEmptyMetric(),
    undeclaredUiSubpathImports: createEmptyMetric(),
    popupConfirmCalls: createEmptyMetric(),
    providerSettingsClassNamesImports: createEmptyMetric(),
    providerSettingsPrimitivesImports: createEmptyMetric(),
    usageSettingsPrimitivesImports: createEmptyMetric(),
    settingsPrimitivesImports: createEmptyMetric(),
    localSettingDividerImports: createEmptyMetric(),
    dialogContentClassOverrides: createEmptyMetric(),
    popoverContentClassOverrides: createEmptyMetric(),
    dropdownMenuContentClassOverrides: createEmptyMetric(),
    selectContentClassOverrides: createEmptyMetric(),
    manualHighZIndexHacks: createEmptyMetric(),
    arbitrarySmallTextClasses: createEmptyMetric(),
    legacySelectorComposites: createEmptyMetric()
  }

  let scannedFiles = 0
  const sortedFiles = [...files].sort((a, b) => a.relativePath.localeCompare(b.relativePath))

  for (const file of sortedFiles) {
    const normalizedPath = file.relativePath.replaceAll('\\', '/')
    if (!isAuditedSourcePath(normalizedPath)) continue
    scannedFiles += 1

    const ext = path.posix.extname(normalizedPath).toLowerCase()
    const isCodeFile = ext !== '.css'
    const isPopupServiceImpl = normalizedPath.includes('/services/popup/')

    recordMetric(
      metrics.undeclaredUiSubpathImports,
      normalizedPath,
      countUndeclaredUiSubpaths(file.content, declaredUiExports)
    )
    recordMetric(metrics.manualHighZIndexHacks, normalizedPath, countMatches(file.content, MANUAL_HIGH_ZINDEX_PATTERN))
    recordMetric(
      metrics.arbitrarySmallTextClasses,
      normalizedPath,
      countMatches(file.content, ARBITRARY_SMALL_TEXT_PATTERN)
    )

    if (!isCodeFile) continue

    recordMetric(metrics.rawButtonElements, normalizedPath, countMatches(file.content, RAW_BUTTON_PATTERN))
    recordMetric(metrics.directRadixImports, normalizedPath, countMatches(file.content, RADIX_IMPORT_PATTERN))
    if (!isPopupServiceImpl) {
      recordMetric(metrics.popupConfirmCalls, normalizedPath, countMatches(file.content, POPUP_CONFIRM_PATTERN))
    }
    const isInProviderPrimitivesDir = normalizedPath.includes('/ProviderSettings/primitives/')
    const providerClassNamesCount =
      countMatches(file.content, PROVIDER_CLASSNAMES_PATTERN) +
      (isInProviderPrimitivesDir ? countMatches(file.content, RELATIVE_PROVIDER_CLASSNAMES_PATTERN) : 0)
    recordMetric(metrics.providerSettingsClassNamesImports, normalizedPath, providerClassNamesCount)
    recordMetric(
      metrics.providerSettingsPrimitivesImports,
      normalizedPath,
      countMatches(file.content, PROVIDER_PRIMITIVES_PATTERN)
    )
    recordMetric(
      metrics.usageSettingsPrimitivesImports,
      normalizedPath,
      countMatches(file.content, USAGE_PRIMITIVES_PATTERN)
    )
    recordMetric(
      metrics.settingsPrimitivesImports,
      normalizedPath,
      countMatches(file.content, SETTINGS_PRIMITIVES_PATTERN)
    )
    recordMetric(
      metrics.localSettingDividerImports,
      normalizedPath,
      countMatches(file.content, SETTING_DIVIDER_PATTERN)
    )
    recordMetric(
      metrics.dialogContentClassOverrides,
      normalizedPath,
      countMatches(file.content, DIALOG_OVERRIDE_PATTERN)
    )
    recordMetric(
      metrics.popoverContentClassOverrides,
      normalizedPath,
      countMatches(file.content, POPOVER_OVERRIDE_PATTERN)
    )
    recordMetric(
      metrics.dropdownMenuContentClassOverrides,
      normalizedPath,
      countMatches(file.content, DROPDOWN_OVERRIDE_PATTERN)
    )
    recordMetric(
      metrics.selectContentClassOverrides,
      normalizedPath,
      countMatches(file.content, SELECT_OVERRIDE_PATTERN)
    )
    recordMetric(
      metrics.legacySelectorComposites,
      normalizedPath,
      countMatches(file.content, LEGACY_SELECTOR_COMPOSITES_PATTERN)
    )
  }

  return {
    scannedFiles,
    declaredUiExports: [...declaredUiExports],
    metrics
  }
}

export function walkSourceDirectory(rootDir: string, baseDir = rootDir): SourceFileInput[] {
  const results: SourceFileInput[] = []
  if (!fs.existsSync(rootDir)) return results

  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const fullPath = path.join(rootDir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'out') continue
      results.push(...walkSourceDirectory(fullPath, baseDir))
    } else if (entry.isFile()) {
      const relativePath = path.relative(baseDir, fullPath).replaceAll('\\', '/')
      if (!isAuditedSourcePath(relativePath)) continue
      results.push({
        relativePath,
        content: fs.readFileSync(fullPath, 'utf8')
      })
    }
  }
  return results
}

export function compareReports(baseline: UiDuplicationReport, current: UiDuplicationReport): MetricComparison[] {
  const keys = Object.keys(current.metrics) as MetricKey[]
  return keys.map((metric) => {
    const baseMetric = baseline.metrics[metric] ?? createEmptyMetric()
    const currMetric = current.metrics[metric]
    return {
      metric,
      baselineOccurrences: baseMetric.occurrences,
      currentOccurrences: currMetric.occurrences,
      deltaOccurrences: currMetric.occurrences - baseMetric.occurrences,
      baselineFiles: baseMetric.files,
      currentFiles: currMetric.files,
      deltaFiles: currMetric.files - baseMetric.files
    }
  })
}

export function formatMarkdownReport(report: UiDuplicationReport, comparisons?: readonly MetricComparison[]): string {
  const lines: string[] = [
    `# UI Duplication Baseline Report`,
    '',
    `- Scanned renderer source files (non-test): **${report.scannedFiles}**`,
    `- Declared \`@cherrystudio/ui\` subpath exports: **${report.declaredUiExports.length}**`,
    ''
  ]

  if (comparisons) {
    lines.push('| Metric | Baseline (occ / files) | Current (occ / files) | Delta (occ / files) |')
    lines.push('| --- | --- | --- | --- |')
    for (const row of comparisons) {
      const dOcc = row.deltaOccurrences > 0 ? `+${row.deltaOccurrences}` : `${row.deltaOccurrences}`
      const dFiles = row.deltaFiles > 0 ? `+${row.deltaFiles}` : `${row.deltaFiles}`
      lines.push(
        `| \`${row.metric}\` | ${row.baselineOccurrences} / ${row.baselineFiles} | ${row.currentOccurrences} / ${row.currentFiles} | ${dOcc} / ${dFiles} |`
      )
    }
  } else {
    lines.push('| Metric | Occurrences | Files |')
    lines.push('| --- | --- | --- |')
    for (const [metric, summary] of Object.entries(report.metrics)) {
      lines.push(`| \`${metric}\` | ${summary.occurrences} | ${summary.files} |`)
    }
  }

  return lines.join('\n')
}

function stripFileLists(report: UiDuplicationReport): Record<string, unknown> {
  const compactMetrics: Record<string, { occurrences: number; files: number }> = {}
  for (const [key, value] of Object.entries(report.metrics)) {
    compactMetrics[key] = { occurrences: value.occurrences, files: value.files }
  }
  return {
    scannedFiles: report.scannedFiles,
    declaredUiExports: report.declaredUiExports,
    metrics: compactMetrics
  }
}

export function runRepoAudit(repoRoot: string): UiDuplicationReport {
  const uiPkgPath = path.join(repoRoot, 'packages/ui/package.json')
  const rendererDir = path.join(repoRoot, 'src/renderer')
  const uiPkg = JSON.parse(fs.readFileSync(uiPkgPath, 'utf8')) as { exports?: Record<string, unknown> }
  const declared = collectDeclaredUiSubpaths(uiPkg)
  const sources = walkSourceDirectory(rendererDir, repoRoot)
  return analyzeSources(sources, declared)
}

function parseArgs(argv: readonly string[]): {
  json: boolean
  verbose: boolean
  comparePath?: string
  failOnRegression: boolean
} {
  const result: { json: boolean; verbose: boolean; comparePath?: string; failOnRegression: boolean } = {
    json: false,
    verbose: false,
    failOnRegression: false
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json') result.json = true
    else if (arg === '--verbose') result.verbose = true
    else if (arg === '--fail-on-regression') result.failOnRegression = true
    else if (arg === '--compare') {
      const next = argv[i + 1]
      if (!next) throw new Error('--compare requires a baseline JSON file path')
      result.comparePath = next
      i += 1
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: tsx scripts/ui-duplication-baseline.ts [--json] [--verbose] [--compare <baseline.json>] [--fail-on-regression]'
      )
      process.exit(0)
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  return result
}

function main(): void {
  const args = parseArgs(process.argv.slice(2))
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const report = runRepoAudit(repoRoot)

  let comparisons: MetricComparison[] | undefined
  if (args.comparePath) {
    const baseline = JSON.parse(fs.readFileSync(path.resolve(args.comparePath), 'utf8')) as UiDuplicationReport
    comparisons = compareReports(baseline, report)
  }

  if (args.json) {
    const payload = args.verbose ? report : stripFileLists(report)
    console.log(JSON.stringify(comparisons ? { report: payload, comparisons } : payload, null, 2))
  } else {
    console.log(formatMarkdownReport(report, comparisons))
  }

  if (args.failOnRegression && comparisons) {
    const regressions = comparisons.filter((row) => row.deltaOccurrences > 0 || row.deltaFiles > 0)
    if (regressions.length > 0) {
      console.error(
        `UI duplication regression detected in ${regressions.length} metric(s): ${regressions.map((r) => r.metric).join(', ')}`
      )
      process.exit(1)
    }
  }
}

const isEntrypoint =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))

if (isEntrypoint) {
  main()
}
