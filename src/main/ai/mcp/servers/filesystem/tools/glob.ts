import fs from 'fs/promises'
import path from 'path'

import type { CallToolResult } from '@modelcontextprotocol/server'
import * as z from 'zod'

import { logger, MAX_FILES_LIMIT, RIPGREP_TIMEOUT_MS, streamRipgrep, validatePath } from '../types'

// Schema definition
export const GlobToolSchema = z.object({
  pattern: z.string().describe('The glob pattern to match files against'),
  path: z
    .string()
    .optional()
    .describe('The directory to search in (must be absolute path). Defaults to the first configured root')
})

// Tool definition with detailed description
export const globToolDefinition = {
  title: 'Find files',
  description: `Find files by glob pattern (**/*.ts, src/*.js), newest first, max 100. Paths must stay inside the workspace root. Defaults to the first configured root.`,
  inputSchema: GlobToolSchema
}

// Handler implementation
export async function handleGlobTool(
  args: z.infer<typeof GlobToolSchema>,
  baseDirs: readonly string[]
): Promise<CallToolResult> {
  const searchPath = args.path || baseDirs[0]
  const validPath = await validatePath(searchPath, baseDirs)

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

  const files: string[] = []
  let truncated = false

  // Build ripgrep arguments for file listing using --glob=pattern format
  const rgArgs: string[] = [
    '--files',
    '--sortr=modified',
    '--follow',
    '--hidden',
    `--glob=${pattern}`,
    '--glob=!.git/*',
    '--glob=!node_modules/*',
    '--glob=!dist/*',
    '--glob=!build/*',
    '--glob=!__pycache__/*',
    '.'
  ]

  // Use ripgrep for file listing
  logger.debug('Running ripgrep with args', { rgArgs })
  const rg = await streamRipgrep(rgArgs, { timeoutMs: RIPGREP_TIMEOUT_MS, cwd: validPath })
  for await (const line of rg.lines) {
    const filePath = line.trim()
    if (!filePath) continue

    const absolutePath = path.isAbsolute(filePath) ? filePath : path.resolve(validPath, filePath)

    try {
      // Re-validate each result to filter out symlink escapes (--follow traverses symlinks)
      await validatePath(absolutePath, baseDirs)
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
