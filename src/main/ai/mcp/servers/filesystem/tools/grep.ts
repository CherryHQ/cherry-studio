import fs from 'fs/promises'
import path from 'path'

import type { CallToolResult } from '@modelcontextprotocol/server'
import * as z from 'zod'

import { isTextByContent } from '@main/utils/file'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import { MB } from '@shared/utils/constants'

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

const MAX_REPORTED_OVERSIZE_PATHS = 5
const MAX_READ_FILE_MIB = MAX_READ_FILE_BYTES / MB
// Matches ripgrep ignore::walk's --max-filesize debug record (verified on 14.1.1 & 15.2.0);
// `[^|]+?` handles Windows build paths with drive-letter colons and varying source line numbers.
const OVERSIZE_SKIP_DEBUG_RE = /^rg: DEBUG\|ignore::walk\|[^|]+?:\d+: ignoring (.+): (\d+) bytes$/

// Handler implementation
export async function handleGrepTool(data: z.infer<typeof GrepToolSchema>, baseDir: string): Promise<CallToolResult> {
  if (!data.pattern) {
    throw new Error('Pattern is required for grep')
  }

  const searchPath = data.path || baseDir
  const validPath = await validatePath(searchPath, baseDir)
  let isDirectory = false
  try {
    const stats = await fs.stat(validPath)
    isDirectory = stats.isDirectory()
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
    '--ignore-case',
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
  ]

  if (data.include) {
    for (const pat of data.include
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean)) {
      rgArgs.push('--glob', pat)
    }
  }

  if (isDirectory) {
    rgArgs.push('--debug')
  }

  // `--` ends ripgrep option parsing so a pattern like `--pre=<cmd>` is treated as a
  // literal search pattern instead of the preprocessor flag (arg-injection → RCE).
  rgArgs.push('--', data.pattern, validPath)

  const binaryFileCache = new Map<string, boolean>()
  let skippedOversizeCount = 0
  const skippedOversizeCandidates: string[] = []
  let inDebugRecord = false

  const onStderrLine = isDirectory
    ? (line: string): boolean => {
        if (line.startsWith('rg: DEBUG|')) {
          inDebugRecord = true
          const match = OVERSIZE_SKIP_DEBUG_RE.exec(line)
          if (match && Number(match[2]) > MAX_READ_FILE_BYTES) {
            skippedOversizeCount++
            if (skippedOversizeCandidates.length < MAX_REPORTED_OVERSIZE_PATHS) {
              skippedOversizeCandidates.push(match[1])
            }
          }
          return false
        }
        if (line.startsWith('rg: ')) {
          inDebugRecord = false
        }
        return !inDebugRecord
      }
    : undefined

  const rg = await streamRipgrep(rgArgs, { timeoutMs: RIPGREP_TIMEOUT_MS, onStderrLine })
  let sawOutput = false
  for await (const line of rg.lines) {
    if (!line) continue
    sawOutput = true
    const parsedMatch = parseRipgrepMatch(line)
    if (!parsedMatch) continue

    const absoluteFilePath = path.isAbsolute(parsedMatch.file)
      ? parsedMatch.file
      : path.resolve(baseDir, parsedMatch.file)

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
        ? parsedMatch.content.substring(0, MAX_LINE_LENGTH) + '...'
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
    // A search that ran always prints a summary record, so exit 2 with no output means ripgrep rejected the pattern or arguments.
    if (result.exitCode === 2 && !sawOutput) {
      throw new Error(`grep failed: ${result.stderr.trim() || 'ripgrep exited with code 2'}`)
    }
    if (result.exitCode !== 0 && result.exitCode !== 1 && result.exitCode !== 2) {
      throw new Error(`grep failed: ripgrep exited with code ${result.exitCode}`)
    }
  }

  const validatedSkippedPaths: string[] = []
  for (const candidate of skippedOversizeCandidates) {
    try {
      validatedSkippedPaths.push(await validatePath(candidate, baseDir))
    } catch {
      logger.debug('Skipping oversized path outside workspace root', { file: candidate })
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

  if (skippedOversizeCount > 0) {
    const noun = skippedOversizeCount === 1 ? 'file' : 'files'
    const sample = validatedSkippedPaths.length > 0 ? `, including ${validatedSkippedPaths.join(', ')}` : ''
    output.push('')
    output.push(
      `(Skipped ${skippedOversizeCount} ${noun} over ${MAX_READ_FILE_MIB} MiB${sample}; results may be incomplete. Search a skipped text file directly by path.)`
    )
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
