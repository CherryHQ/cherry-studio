import fs from 'fs/promises'
import path from 'path'

import type { CallToolResult } from '@modelcontextprotocol/server'
import * as z from 'zod'

import { isTextByContent } from '@main/utils/file'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import { clampSurrogateBoundary } from '@shared/utils/text'

import type { GrepMatch } from '../types'
import {
  logger,
  MAX_GREP_MATCHES,
  MAX_LINE_LENGTH,
  MAX_READ_FILE_BYTES,
  RIPGREP_TIMEOUT_MS,
  streamRipgrep,
  validatePath
} from '../types'

// Schema definition
export const GrepToolSchema = z.object({
  pattern: z.string().describe('The regex pattern to search for in file contents'),
  path: z
    .string()
    .optional()
    .describe('The directory to search in (must be absolute path). Defaults to the base directory'),
  include: z.string().optional().describe('File pattern to include in the search (e.g. "*.js", "*.{ts,tsx}")')
})

// Tool definition with detailed description
export const grepToolDefinition = {
  title: 'Search file contents',
  description: `Search file contents by regex, returning paths and line numbers, max 100. Narrow with include and path.`,
  inputSchema: GrepToolSchema
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function decodeRipgrepText(value: unknown): string {
  if (!isRecord(value)) {
    throw new Error('Unexpected ripgrep text format')
  }
  if (typeof value.text === 'string') {
    return value.text
  }
  if (typeof value.bytes === 'string') {
    return Buffer.from(value.bytes, 'base64').toString('utf-8')
  }
  throw new Error('Unexpected ripgrep text format')
}

function parseRipgrepMatch(line: string): GrepMatch | null {
  let message: unknown
  try {
    message = JSON.parse(line)
  } catch {
    throw new Error('Unexpected ripgrep output format')
  }
  if (!isRecord(message) || typeof message.type !== 'string') {
    throw new Error('Unexpected ripgrep output format')
  }
  if (message.type !== 'match') {
    return null
  }
  if (!isRecord(message.data)) {
    throw new Error('Unexpected ripgrep match format')
  }

  const lineNum = message.data.line_number
  if (typeof lineNum !== 'number' || !Number.isInteger(lineNum) || lineNum < 1) {
    throw new Error('Unexpected ripgrep line number')
  }

  return {
    file: decodeRipgrepText(message.data.path),
    line: lineNum,
    content: decodeRipgrepText(message.data.lines).replace(/\r?\n$/, '')
  }
}

function splitIncludePatterns(include: string): string[] {
  const patterns: string[] = []
  let start = 0
  let braceDepth = 0
  let inCharClass = false
  let charClassStart = -1

  for (let i = 0; i < include.length; i++) {
    const ch = include[i]
    if (inCharClass) {
      // A leading `]` (optionally after `!` or `^`) is a literal character, not the class closer.
      if (
        ch === ']' &&
        i > charClassStart + 1 &&
        !(i === charClassStart + 2 && (include[charClassStart + 1] === '!' || include[charClassStart + 1] === '^'))
      ) {
        inCharClass = false
      }
      continue
    }
    if (ch === '[') {
      inCharClass = true
      charClassStart = i
    } else if (ch === '{') {
      braceDepth++
    } else if (ch === '}' && braceDepth > 0) {
      braceDepth--
    } else if (ch === ',' && braceDepth === 0) {
      const pattern = include.slice(start, i).trim()
      if (pattern) patterns.push(pattern)
      start = i + 1
    }
  }

  const tail = include.slice(start).trim()
  if (tail) patterns.push(tail)
  return patterns
}

// Handler implementation
export async function handleGrepTool(
  data: z.infer<typeof GrepToolSchema>,
  baseDir: string,
  signal?: AbortSignal
): Promise<CallToolResult> {
  if (!data.pattern) {
    throw new Error('Pattern is required for grep')
  }

  const searchPath = data.path || baseDir
  const validPath = await validatePath(searchPath, baseDir)
  let isDirectory: boolean
  try {
    isDirectory = (await fs.stat(validPath)).isDirectory()
  } catch (error: unknown) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      throw new Error(`Path not found: ${validPath}`)
    }
    throw error
  }

  const matches: GrepMatch[] = []
  let truncated = false

  // Build ripgrep arguments
  const rgArgs: string[] = [
    '--no-config',
    '--json',
    '--no-messages',
    // Falls back to PCRE2 for look-around and backreferences, which the default engine rejects.
    '--engine',
    'auto',
    '--max-filesize',
    String(MAX_READ_FILE_BYTES),
    '--ignore-case'
  ]

  if (data.include) {
    for (const pat of splitIncludePatterns(data.include)) {
      rgArgs.push('--glob', pat)
    }
  }

  // Apply default exclusions after user includes so broad patterns like `*.ts` do not re-include them.
  rgArgs.push(
    '--glob',
    '!.git/**',
    '--glob',
    '!node_modules/**',
    '--glob',
    '!dist/**',
    '--glob',
    '!build/**',
    '--glob',
    '!__pycache__/**'
  )

  // `--` ends ripgrep option parsing so a pattern like `--pre=<cmd>` is treated as a
  // literal search pattern instead of the preprocessor flag (arg-injection → RCE).
  rgArgs.push('--', data.pattern, isDirectory ? '.' : validPath)

  const binaryFileCache = new Map<string, boolean>()
  const rg = await streamRipgrep(rgArgs, {
    timeoutMs: RIPGREP_TIMEOUT_MS,
    signal,
    ...(isDirectory ? { cwd: validPath } : {})
  })
  const matchBaseDir = isDirectory ? validPath : baseDir
  let sawOutput = false
  for await (const line of rg.lines) {
    if (!line) continue
    sawOutput = true
    const parsedMatch = parseRipgrepMatch(line)
    if (!parsedMatch) continue

    const absoluteFilePath = path.isAbsolute(parsedMatch.file)
      ? parsedMatch.file
      : path.resolve(matchBaseDir, parsedMatch.file)

    // Re-validate each result to filter out symlink escapes
    try {
      await validatePath(absoluteFilePath, baseDir)
    } catch {
      logger.debug('Skipping grep match outside workspace root', { file: absoluteFilePath })
      continue
    }

    // ripgrep only auto-skips binary files it reaches by traversal; one named
    // explicitly on the command line is searched up to its first NUL byte.
    let binary = binaryFileCache.get(absoluteFilePath)
    if (binary === undefined) {
      binary = !(await isTextByContent(AbsoluteFilePathSchema.parse(absoluteFilePath)))
      binaryFileCache.set(absoluteFilePath, binary)
    }
    if (binary) continue

    if (matches.length >= MAX_GREP_MATCHES) {
      truncated = true
      break
    }

    const truncatedLine =
      parsedMatch.content.length > MAX_LINE_LENGTH
        ? parsedMatch.content.substring(0, clampSurrogateBoundary(parsedMatch.content, MAX_LINE_LENGTH)) + '...'
        : parsedMatch.content

    matches.push({
      file: absoluteFilePath,
      line: parsedMatch.line,
      content: truncatedLine.trim()
    })
  }

  const result = await rg.result
  if (!result.started) {
    throw new Error('grep is unavailable: the bundled ripgrep binary could not be started')
  }
  if (!truncated && !result.timedOut) {
    /**
     * @quirk ripgrep-exit-2-partial-matches: Treat ripgrep exit code 2 with stdout as partial matches instead of a fatal error
     * @why ripgrep exits 2 whenever any path fails (e.g. unreadable directory) even after emitting valid JSON matches and a summary record
     * @revisit Never remove; ripgrep intentionally uses exit code 2 for partial path errors
     */
    if (result.exitCode === 2 && !sawOutput) {
      throw new Error(`grep failed: ${result.stderr.trim() || 'ripgrep exited with code 2'}`)
    }
    if (result.exitCode !== 0 && result.exitCode !== 1 && result.exitCode !== 2) {
      throw new Error(`grep failed: ripgrep exited with code ${result.exitCode}`)
    }
  }

  // Format output
  const output: string[] = []

  if (matches.length === 0) {
    output.push('No matches found')
  } else {
    // Group matches by file
    const fileGroups = new Map<string, GrepMatch[]>()
    matches.forEach((match) => {
      if (!fileGroups.has(match.file)) {
        fileGroups.set(match.file, [])
      }
      fileGroups.get(match.file)!.push(match)
    })

    // Format grouped matches - always use absolute paths
    fileGroups.forEach((fileMatches, filePath) => {
      output.push(`\n${filePath}:`)
      fileMatches.forEach((match) => {
        output.push(`  ${match.line}: ${match.content}`)
      })
    })

    if (truncated) {
      output.push('')
      output.push(`(Results truncated to ${MAX_GREP_MATCHES} matches. Consider using a more specific pattern or path.)`)
    }
  }

  if (result.timedOut) {
    output.push('')
    output.push(
      `(Search stopped after ${RIPGREP_TIMEOUT_MS / 1000}s; results may be incomplete. Narrow the path or include pattern.)`
    )
  } else if (!truncated && result.exitCode === 2) {
    output.push('')
    output.push('(Some paths could not be searched; results may be incomplete.)')
  }

  return {
    content: [
      {
        type: 'text',
        text: output.join('\n')
      }
    ]
  }
}
