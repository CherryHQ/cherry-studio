/** Extract and validate source-colocated `/** @quirk ... @why ... @revisit ... *\/` JSDoc blocks via TS 7.1 AST. */
import * as fs from 'node:fs'
import * as path from 'node:path'

import { type Node, SyntaxKind } from '@typescript/native/ast'
import { getLeadingCommentRanges, getTrailingCommentRanges } from '@typescript/native/ast/scanner'
import { API } from '@typescript/native/sync'

export const MAX_QUIRK_LINES = 6

export interface QuirkBlock {
  file: string
  startLine: number
  endLine: number
  lineCount: number
  quirk: string
  why: string
  revisit: string
  raw: string
}

export interface QuirkValidationError {
  file: string
  startLine: number
  message: string
}

export interface QuirkScanResult {
  quirks: QuirkBlock[]
  errors: QuirkValidationError[]
}

const lineNumberAt = (content: string, offset: number): number => {
  let line = 1
  for (let i = 0; i < offset && i < content.length; i += 1) {
    if (content.charCodeAt(i) === 10) line += 1
  }
  return line
}

const parseQuirkComment = (
  file: string,
  raw: string,
  startLine: number
): { block?: QuirkBlock; error?: QuirkValidationError } => {
  const lines = raw.split(/\r?\n/u)
  const lineCount = lines.length
  const endLine = startLine + lineCount - 1

  const cleaned = lines
    .map((line) =>
      line
        .replace(/^\s*\/\*\*\s?/u, '')
        .replace(/\s*\*\/\s*$/u, '')
        .replace(/^\s*\*\s?/u, '')
        .trim()
    )
    .filter((line) => line.length > 0)

  const extractTag = (tag: string): string => {
    const prefix = `@${tag}`
    const found = cleaned.find(
      (line) => line === prefix || line.startsWith(`${prefix} `) || line.startsWith(`${prefix}\t`)
    )
    if (!found) return ''
    return found.slice(prefix.length).trim()
  }

  const quirk = extractTag('quirk')
  const why = extractTag('why')
  const revisit = extractTag('revisit')

  const problems: string[] = []
  if (lineCount > MAX_QUIRK_LINES) {
    problems.push(`exceeds ${MAX_QUIRK_LINES}-line cap (${lineCount} lines)`)
  }
  if (!quirk) problems.push('missing non-empty @quirk description')
  if (!why) problems.push('missing non-empty @why root cause')
  if (!revisit) problems.push('missing non-empty @revisit condition')

  if (problems.length > 0) {
    return {
      error: {
        file,
        startLine,
        message: `invalid @quirk block: ${problems.join('; ')}`
      }
    }
  }

  return {
    block: {
      file,
      startLine,
      endLine,
      lineCount,
      quirk,
      why,
      revisit,
      raw
    }
  }
}

/**
 * Uses `@typescript/native/sync` full AST parsing plus leading/trailing comment ranges
 * so template interpolations (`${...}`), JSX, and regex literals never desync comment detection,
 * while `@quirk` text inside strings/templates is ignored.
 */
export function scanQuirksInSource(file: string, content: string, sharedApi?: API): QuirkScanResult {
  if (!content.includes('@quirk')) return { quirks: [], errors: [] }

  const quirks: QuirkBlock[] = []
  const errors: QuirkValidationError[] = []
  const seenOffsets = new Set<number>()

  const inspectRange = (pos: number, end: number, kind: SyntaxKind): void => {
    if (kind !== SyntaxKind.MultiLineCommentTrivia || seenOffsets.has(pos)) return
    seenOffsets.add(pos)
    const raw = content.slice(pos, end)
    if (!raw.startsWith('/**') || !/@quirk\b/u.test(raw)) return
    const startLine = lineNumberAt(content, pos)
    const parsed = parseQuirkComment(file, raw, startLine)
    if (parsed.block) quirks.push(parsed.block)
    if (parsed.error) errors.push(parsed.error)
  }

  const runWithApi = (api: API): void => {
    using parsed = api.createSourceFile(file, content)
    const visit = (node: Node): void => {
      const leading = getLeadingCommentRanges(content, node.pos)
      if (leading) {
        for (const r of leading) inspectRange(r.pos, r.end, r.kind)
      }
      const trailing = getTrailingCommentRanges(content, node.end)
      if (trailing) {
        for (const r of trailing) inspectRange(r.pos, r.end, r.kind)
      }
      node.forEachChild(visit)
    }
    visit(parsed.sourceFile)
  }

  if (sharedApi) {
    runWithApi(sharedApi)
  } else {
    using api = new API()
    runWithApi(api)
  }

  quirks.sort((a, b) => a.startLine - b.startLine)
  errors.sort((a, b) => a.startLine - b.startLine)
  return { quirks, errors }
}

/** Fallback scanner used only when a working-tree file fails TypeScript parsing. */
export function scanQuirksFallback(file: string, content: string): QuirkScanResult {
  const quirks: QuirkBlock[] = []
  const errors: QuirkValidationError[] = []
  const commentRe = /\/\*\*[\s\S]*?\*\//gu
  let match: RegExpExecArray | null
  while ((match = commentRe.exec(content)) !== null) {
    const raw = match[0]
    if (!/@quirk\b/u.test(raw)) continue
    const startLine = lineNumberAt(content, match.index)
    const parsed = parseQuirkComment(file, raw, startLine)
    if (parsed.block) quirks.push(parsed.block)
    if (parsed.error) errors.push(parsed.error)
  }
  return { quirks, errors }
}

export function scanQuirksInFile(repoRelativePath: string, absolutePath: string, sharedApi?: API): QuirkScanResult {
  if (!fs.existsSync(absolutePath) || !fs.statSync(absolutePath).isFile()) {
    return { quirks: [], errors: [] }
  }
  const content = fs.readFileSync(absolutePath, 'utf8')
  if (!content.includes('@quirk')) return { quirks: [], errors: [] }
  try {
    return scanQuirksInSource(repoRelativePath, content, sharedApi)
  } catch {
    return scanQuirksFallback(repoRelativePath, content)
  }
}

const QUIRK_SOURCE_EXT = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/u
const QUIRK_SKIP_DIRS = new Set(['node_modules', 'dist', 'out', '.git', 'build', 'coverage', '__tests__', 'tests'])

function walkSourceFiles(dir: string, out: string[]): void {
  if (!fs.existsSync(dir)) return
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (QUIRK_SKIP_DIRS.has(entry.name)) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      walkSourceFiles(full, out)
    } else if (entry.isFile() && QUIRK_SOURCE_EXT.test(entry.name)) {
      out.push(full)
    }
  }
}

/** Validates all `/** @quirk ... *\/` JSDoc blocks across `src/` and `packages/`. */
export function checkQuirksInRepo(repoRoot: string): QuirkValidationError[] {
  const candidates: string[] = []
  for (const rootDir of ['src', 'packages', 'plugins']) {
    walkSourceFiles(path.join(repoRoot, rootDir), candidates)
  }
  const errors: QuirkValidationError[] = []
  using api = new API()
  for (const abs of candidates) {
    const content = fs.readFileSync(abs, 'utf8')
    if (!content.includes('@quirk')) continue
    const rel = path.relative(repoRoot, abs).replaceAll('\\', '/')
    let result: QuirkScanResult
    try {
      result = scanQuirksInSource(rel, content, api)
    } catch {
      result = scanQuirksFallback(rel, content)
    }
    errors.push(...result.errors)
  }
  return errors
}

if (require.main === module) {
  const root = path.resolve(__dirname, '../..')
  const errors = checkQuirksInRepo(root)
  if (errors.length > 0) {
    console.error(`Found ${errors.length} malformed @quirk block(s):`)
    for (const err of errors) console.error(`  ${err.file}:${err.startLine} — ${err.message}`)
    process.exitCode = 1
  } else {
    console.log('Quirk annotations OK.')
  }
}
