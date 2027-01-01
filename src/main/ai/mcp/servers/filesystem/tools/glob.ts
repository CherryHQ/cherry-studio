import fs from 'fs/promises'
import path from 'path'

import type { CallToolResult } from '@modelcontextprotocol/server'
import * as z from 'zod'

import { createGlobMatcher } from '../globPattern'
import { logger, MAX_FILES_LIMIT, RIPGREP_TIMEOUT_MS, streamRipgrep, validatePath } from '../types'

// Schema definition
export const GlobToolSchema = z.object({
  pattern: z.string().describe('The glob pattern to match files against'),
  path: z
    .string()
    .optional()
    .describe('The directory to search in (must be absolute path). Defaults to the base directory')
})

// Tool definition with detailed description
export const globToolDefinition = {
  title: 'Find files',
  description: `Find files by glob pattern (**/*.ts, src/*.js), newest first, max 100. Paths must stay inside the workspace root.`,
  inputSchema: GlobToolSchema
}

// Handler implementation
export async function handleGlobTool(
  args: z.infer<typeof GlobToolSchema>,
  baseDir: string,
  signal?: AbortSignal,
  options: { followSymlinks?: boolean; hidden?: boolean } = {}
): Promise<CallToolResult> {
  const searchPath = args.path || baseDir
  const validPath = await validatePath(searchPath, baseDir)

  // Verify the search directory exists
  try {
    const stats = await fs.stat(validPath)
    if (!stats.isDirectory()) {
      throw new Error(`Path is not a directory: ${validPath}`)
    }
  } catch (error: unknown) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      throw new Error(`Directory not found: ${validPath}`)
    }
    throw error
  }

  // Validate pattern
  const pattern = args.pattern.trim()
  if (!pattern) {
    throw new Error('Pattern cannot be empty')
  }

  const matchesPattern = createGlobMatcher([pattern])
  const files: string[] = []
  let truncated = false
  let sawOutput = false

  // Match the pattern in-process so a positive glob cannot override ignore rules or hidden files.
  const rgArgs: string[] = [
    '--files',
    '--sortr=modified',
    '--no-require-git',
    ...(options.followSymlinks === false ? [] : ['--follow']),
    ...(options.hidden === false ? [] : ['--hidden']),
    '--glob=!**/.git/**',
    '--glob=!**/node_modules/**',
    '--glob=!**/dist/**',
    '--glob=!**/build/**',
    '--glob=!**/__pycache__/**',
    '.'
  ]

  // Use ripgrep for file listing
  logger.debug('Running ripgrep with args', { rgArgs })
  const rg = await streamRipgrep(rgArgs, { timeoutMs: RIPGREP_TIMEOUT_MS, cwd: validPath, signal })
  for await (const line of rg.lines) {
    const filePath = line.trim()
    if (!filePath) continue
    sawOutput = true

    const absolutePath = path.isAbsolute(filePath) ? filePath : path.resolve(validPath, filePath)
    if (!matchesPattern(path.relative(validPath, absolutePath))) continue

    try {
      // Re-validate each result to filter out symlink escapes (--follow traverses symlinks)
      await validatePath(absolutePath, baseDir)
      if (!(await fs.stat(absolutePath)).isFile()) continue
      if (files.length === MAX_FILES_LIMIT) {
        truncated = true
        break
      }
      files.push(absolutePath)
    } catch (error) {
      logger.debug('Failed to stat or validate file from ripgrep output, skipping', { file: absolutePath, error })
    }
  }
  const rgResult = await rg.result
  logger.debug('Ripgrep result', { started: rgResult.started, exitCode: rgResult.exitCode, fileCount: files.length })
  if (!rgResult.started) {
    throw new Error('glob is unavailable: the bundled ripgrep binary could not be started')
  }
  if (!truncated && !rgResult.timedOut && !signal?.aborted) {
    if (rgResult.exitCode === 2 && !sawOutput) {
      throw new Error(`glob failed: ${rgResult.stderr.trim() || 'ripgrep exited with code 2'}`)
    }
    if (rgResult.exitCode !== 0 && rgResult.exitCode !== 1 && rgResult.exitCode !== 2) {
      throw new Error(`glob failed: ripgrep exited with code ${rgResult.exitCode}`)
    }
  }

  // Format output - always use absolute paths
  const output: string[] = []
  if (files.length === 0) {
    output.push(`No files found matching pattern "${args.pattern}" in ${validPath}`)
  } else {
    output.push(...files)
    if (truncated) {
      output.push('')
      output.push(`(Results truncated to ${MAX_FILES_LIMIT} files. Consider using a more specific pattern.)`)
    }
  }
  if (rgResult.timedOut) {
    output.push('')
    output.push(
      `(Search stopped after ${RIPGREP_TIMEOUT_MS / 1000}s; results may be incomplete. Narrow the path or pattern.)`
    )
  } else if (!truncated && rgResult.exitCode === 2) {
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
