import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

import matter from 'gray-matter'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import { unified } from 'unified'

export interface DocBudgetsConfig {
  version: 1
  defaults: {
    domainReadmeMaxWords: number
  }
  baselines: Record<string, number>
}

export interface LoadedBudgets {
  config: DocBudgetsConfig
  configIdentity: string
  filePath?: string
  error?: string
}

export const DEFAULT_DOMAIN_README_MAX_WORDS = 1500

export const DEFAULT_BUDGETS: DocBudgetsConfig = {
  version: 1,
  defaults: {
    domainReadmeMaxWords: DEFAULT_DOMAIN_README_MAX_WORDS
  },
  baselines: {}
}

export function parseDocBudgets(raw: string): { config?: DocBudgetsConfig; error?: string } {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return { error: `invalid JSON in doc-budgets file: ${error instanceof Error ? error.message : String(error)}` }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { error: 'doc-budgets root must be a JSON object' }
  }
  const obj = parsed as Record<string, unknown>
  if (obj.version !== 1) {
    return { error: `unsupported doc-budgets version: ${String(obj.version)} (expected 1)` }
  }
  const defaults = obj.defaults as Record<string, unknown> | undefined
  if (
    !defaults ||
    typeof defaults !== 'object' ||
    typeof defaults.domainReadmeMaxWords !== 'number' ||
    !Number.isInteger(defaults.domainReadmeMaxWords) ||
    defaults.domainReadmeMaxWords < 1
  ) {
    return { error: 'doc-budgets defaults.domainReadmeMaxWords must be a positive integer' }
  }
  const baselinesRaw = obj.baselines
  if (typeof baselinesRaw !== 'object' || baselinesRaw === null || Array.isArray(baselinesRaw)) {
    return { error: 'doc-budgets baselines must be an object mapping repo-relative paths to positive integers' }
  }
  const baselines: Record<string, number> = {}
  for (const [key, value] of Object.entries(baselinesRaw as Record<string, unknown>)) {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
      return { error: `doc-budgets baseline for ${key} must be a positive integer` }
    }
    baselines[key.replaceAll('\\', '/')] = value
  }
  return {
    config: {
      version: 1,
      defaults: { domainReadmeMaxWords: defaults.domainReadmeMaxWords },
      baselines
    }
  }
}

export function loadBudgets(repoRoot: string, budgetsRelPath?: string): LoadedBudgets {
  if (!budgetsRelPath) {
    return {
      config: DEFAULT_BUDGETS,
      configIdentity: createHash('sha256').update(JSON.stringify(DEFAULT_BUDGETS)).digest('hex')
    }
  }
  const absPath = path.isAbsolute(budgetsRelPath) ? budgetsRelPath : path.resolve(repoRoot, budgetsRelPath)
  if (!fs.existsSync(absPath)) {
    return {
      config: DEFAULT_BUDGETS,
      configIdentity: createHash('sha256').update(`missing:${absPath}`).digest('hex'),
      filePath: absPath,
      error: `budgets file does not exist: ${budgetsRelPath}`
    }
  }
  const raw = fs.readFileSync(absPath, 'utf8')
  const { config, error } = parseDocBudgets(raw)
  const configIdentity = createHash('sha256').update(raw).digest('hex')
  if (error || !config) {
    return {
      config: DEFAULT_BUDGETS,
      configIdentity,
      filePath: absPath,
      error: error ?? 'invalid doc-budgets config'
    }
  }
  return { config, configIdentity, filePath: absPath }
}

/**
 * Counts words in Markdown prose excluding YAML frontmatter, fenced code blocks,
 * and HTML comments. Deterministic across locales for canonical English domain READMEs.
 */
export function countMarkdownProseWords(content: string): number {
  const { content: body } = matter(content)
  const tree = unified().use(remarkParse).use(remarkGfm).parse(body)
  const rangesToStrip: Array<[number, number]> = []

  const collectStripped = (node: {
    type: string
    position?: { start: { offset?: number }; end: { offset?: number } }
    children?: Array<{ type: string; position?: { start: { offset?: number }; end: { offset?: number } } }>
  }): void => {
    if (node.type === 'code' || node.type === 'html') {
      const start = node.position?.start.offset
      const end = node.position?.end.offset
      if (start !== undefined && end !== undefined) rangesToStrip.push([start, end])
      return
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) collectStripped(child)
    }
  }
  collectStripped(tree)
  rangesToStrip.sort((a, b) => a[0] - b[0])

  let prose = ''
  let cursor = 0
  for (const [start, end] of rangesToStrip) {
    if (start > cursor) prose += body.slice(cursor, start) + ' '
    if (end > cursor) cursor = end
  }
  if (cursor < body.length) prose += body.slice(cursor)

  const matches = prose.match(/\S+/gu)
  return matches ? matches.length : 0
}

const DOMAIN_README_RE = /^docs\/dev\/references\/[^/]+\/README\.md$/u

export function isDomainReadmePath(repoRelPath: string): boolean {
  return DOMAIN_README_RE.test(repoRelPath.replaceAll('\\', '/'))
}

export function checkWordBudget(
  repoRelPath: string,
  content: string,
  budgets: DocBudgetsConfig
): { words: number; limit: number; baselined: boolean; exceeded: boolean } | null {
  const normalized = repoRelPath.replaceAll('\\', '/')
  if (!isDomainReadmePath(normalized)) return null
  const words = countMarkdownProseWords(content)
  const baseline = budgets.baselines[normalized]
  const limit = baseline !== undefined ? baseline : budgets.defaults.domainReadmeMaxWords
  return {
    words,
    limit,
    baselined: baseline !== undefined,
    exceeded: words > limit
  }
}
