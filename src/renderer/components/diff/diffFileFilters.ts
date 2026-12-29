import type { DiffFileSummary } from '@cherrystudio/protocol/ui/diff'
import type { DiffReviewedFileEntry } from '@shared/data/cache/cacheValueTypes'

import { isFileReviewed } from './diffReviewStorage'

export interface DiffFilterOptions {
  readonly query: string
  readonly hideTests: boolean
  readonly hideIgnored: boolean
  readonly hideGenerated: boolean
  readonly hideReviewed: boolean
  /** Paths classified as workspace-ignored for the active scope. */
  readonly ignoredPaths?: ReadonlySet<string>
  /** Reviewed entries for the active scope, keyed by file path. */
  readonly reviewedFiles?: Readonly<Record<string, DiffReviewedFileEntry>>
  /** Optional fallback digest lookup when a summary does not carry `contentDigest`. */
  readonly getContentDigest?: (file: DiffFileSummary) => string | undefined
  /** Paths explicitly targeted by navigation that must stay visible regardless of active filters. */
  readonly pinnedPaths?: ReadonlySet<string>
}

export interface DiffFilterHiddenCounts {
  readonly total: number
  readonly search: number
  readonly tests: number
  readonly ignored: number
  readonly generated: number
  readonly reviewed: number
}

export interface DiffFilterResult {
  readonly visibleFiles: DiffFileSummary[]
  readonly hiddenCounts: DiffFilterHiddenCounts
  readonly hasActiveFilters: boolean
  readonly activeToggleCount: number
}

const TEST_DIR_SEGMENT = /(?:^|\/)(?:__tests__|__mocks__|tests|test|e2e|spec|specs)\//i
const TEST_FILE_SUFFIX = /\.(?:test|spec|stories|story|e2e|cy)\.[^./]+$/i
const TEST_GO_FILE = /_test\.go$/i
const TEST_PY_FILE = /(?:^|\/)test_[^/]+\.py$/i

const GENERATED_BASENAMES = new Set([
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'cargo.lock',
  'poetry.lock',
  'pdm.lock',
  'uv.lock',
  'composer.lock',
  'gemfile.lock',
  'go.sum',
  'flake.lock',
  'podfile.lock',
  'package.resolved'
])

const GENERATED_DIR_SEGMENT =
  /(?:^|\/)(?:dist|build|out|coverage|__snapshots__|generated|gen|\.next|\.nuxt|\.tanstack)\//i
const GENERATED_FILE_SUFFIX =
  /(?:\.snap|\.min\.[^./]+|\.map|\.generated\.[^./]+|\.g\.dart|\.pb\.go|\.pb\.ts|\.d\.ts\.map)$/i

function normalizePath(rawPath: string): string {
  return rawPath.replace(/\\/g, '/').replace(/^\.\//, '')
}

export function isTestFilePath(rawPath: string): boolean {
  const normalized = normalizePath(rawPath)
  return (
    TEST_DIR_SEGMENT.test(normalized) ||
    TEST_FILE_SUFFIX.test(normalized) ||
    TEST_GO_FILE.test(normalized) ||
    TEST_PY_FILE.test(normalized)
  )
}

export function isGeneratedFilePath(rawPath: string): boolean {
  const normalized = normalizePath(rawPath)
  const basename = normalized.slice(normalized.lastIndexOf('/') + 1).toLowerCase()
  return (
    GENERATED_BASENAMES.has(basename) ||
    GENERATED_DIR_SEGMENT.test(normalized) ||
    GENERATED_FILE_SUFFIX.test(normalized)
  )
}

export function applyDiffFileFilters(files: readonly DiffFileSummary[], options: DiffFilterOptions): DiffFilterResult {
  const trimmedQuery = options.query.trim().toLowerCase()
  const activeToggleCount =
    (options.hideTests ? 1 : 0) +
    (options.hideIgnored ? 1 : 0) +
    (options.hideGenerated ? 1 : 0) +
    (options.hideReviewed ? 1 : 0)
  const hasActiveFilters = Boolean(trimmedQuery) || activeToggleCount > 0

  if (!hasActiveFilters) {
    return {
      visibleFiles: [...files],
      hiddenCounts: { total: 0, search: 0, tests: 0, ignored: 0, generated: 0, reviewed: 0 },
      hasActiveFilters: false,
      activeToggleCount: 0
    }
  }

  const visibleFiles: DiffFileSummary[] = []
  let search = 0
  let tests = 0
  let ignored = 0
  let generated = 0
  let reviewed = 0

  for (const file of files) {
    if (options.pinnedPaths?.has(file.path)) {
      visibleFiles.push(file)
      continue
    }
    if (options.hideIgnored && options.ignoredPaths?.has(file.path)) {
      ignored += 1
      continue
    }
    if (options.hideTests && isTestFilePath(file.path)) {
      tests += 1
      continue
    }
    if (options.hideGenerated && isGeneratedFilePath(file.path)) {
      generated += 1
      continue
    }
    if (options.hideReviewed) {
      const digest = file.contentDigest ?? options.getContentDigest?.(file)
      if (isFileReviewed(options.reviewedFiles, file.path, digest)) {
        reviewed += 1
        continue
      }
    }
    if (trimmedQuery) {
      const matchesPath = file.path.toLowerCase().includes(trimmedQuery)
      const matchesPrev = file.previousPath?.toLowerCase().includes(trimmedQuery) ?? false
      if (!matchesPath && !matchesPrev) {
        search += 1
        continue
      }
    }
    visibleFiles.push(file)
  }

  return {
    visibleFiles,
    hiddenCounts: {
      total: files.length - visibleFiles.length,
      search,
      tests,
      ignored,
      generated,
      reviewed
    },
    hasActiveFilters,
    activeToggleCount
  }
}
