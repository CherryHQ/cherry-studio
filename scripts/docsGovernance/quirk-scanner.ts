/** Extract and validate source-colocated `/** @quirk ... @why ... @revisit ... *\/` JSDoc blocks via TS 7.1 scanner. */
import * as fs from 'node:fs'

import { LanguageVariant, SyntaxKind } from '@typescript/native/ast'
import { createScanner } from '@typescript/native/ast/scanner'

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
 * Uses `@typescript/native/ast/scanner` to scan real multi-line JSDoc comments while
 * ignoring `@quirk` strings inside string literals, template strings, or regex literals.
 */
export function scanQuirksInSource(file: string, content: string): QuirkScanResult {
  const quirks: QuirkBlock[] = []
  const errors: QuirkValidationError[] = []

  const variant = /\.[jt]sx$/u.test(file) ? LanguageVariant.JSX : LanguageVariant.Standard
  const scanner = createScanner(/* skipTrivia */ false, variant, content)

  let prevEnd = -1
  while (true) {
    const token = scanner.scan()
    if (token === SyntaxKind.EndOfFile) break
    const tokenEnd = scanner.getTokenEnd()
    if (tokenEnd <= prevEnd) {
      if (prevEnd + 1 >= content.length) break
      scanner.resetTokenState(prevEnd + 1)
      prevEnd += 1
      continue
    }
    prevEnd = tokenEnd
    if (token !== SyntaxKind.MultiLineCommentTrivia) continue

    const raw = scanner.getTokenText()
    if (!raw.startsWith('/**') || !/@quirk\b/u.test(raw)) continue

    const startLine = lineNumberAt(content, scanner.getTokenStart())
    const parsed = parseQuirkComment(file, raw, startLine)
    if (parsed.block) quirks.push(parsed.block)
    if (parsed.error) errors.push(parsed.error)
  }

  return { quirks, errors }
}

/** Fallback scanner used only when a working-tree file fails TypeScript lexing. */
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

export function scanQuirksInFile(repoRelativePath: string, absolutePath: string): QuirkScanResult {
  if (!fs.existsSync(absolutePath) || !fs.statSync(absolutePath).isFile()) {
    return { quirks: [], errors: [] }
  }
  const content = fs.readFileSync(absolutePath, 'utf8')
  try {
    return scanQuirksInSource(repoRelativePath, content)
  } catch {
    return scanQuirksFallback(repoRelativePath, content)
  }
}
