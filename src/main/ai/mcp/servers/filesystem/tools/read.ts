import fs from 'fs/promises'
import path from 'path'

import type { CallToolResult } from '@modelcontextprotocol/server'
import iconv from 'iconv-lite'
import * as z from 'zod'

import { getTextFileEncoding } from '@main/utils/file'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import { clampSurrogateBoundary } from '@shared/utils/text'

import { DEFAULT_READ_LIMIT, MAX_LINE_LENGTH, MAX_READ_FILE_BYTES, validatePath } from '../types'

// Schema definition
export const ReadToolSchema = z.object({
  file_path: z.string().describe('The path to the file to read'),
  offset: z.number().optional().describe('The line number to start reading from (1-based)'),
  limit: z.number().optional().describe('The number of lines to read (defaults to 2000)')
})

// Tool definition with detailed description
export const readToolDefinition = {
  title: 'Read file',
  description: `Read a workspace file with line numbers, up to 2000 lines. Use offset and limit for long files.`,
  inputSchema: ReadToolSchema
}

// Handler implementation
export async function handleReadTool(args: z.infer<typeof ReadToolSchema>, baseDir: string): Promise<CallToolResult> {
  const filePath = args.file_path
  const validPath = await validatePath(filePath, baseDir)

  // Check if file exists
  try {
    const stats = await fs.stat(validPath)
    if (!stats.isFile()) {
      throw new Error(`Path is not a file: ${filePath}`)
    }
    if (stats.size > MAX_READ_FILE_BYTES) {
      throw new Error(`File is ${stats.size} bytes, above the ${MAX_READ_FILE_BYTES}-byte read limit: ${filePath}`)
    }
  } catch (error: any) {
    if (error.code === 'ENOENT') {
      throw new Error(`File not found: ${filePath}`)
    }
    throw error
  }

  const encoding = await getTextFileEncoding(AbsoluteFilePathSchema.parse(validPath))
  if (encoding === null) {
    throw new Error(`Cannot read binary file: ${filePath}`)
  }

  const content =
    encoding === 'UTF-8' ? await fs.readFile(validPath, 'utf-8') : iconv.decode(await fs.readFile(validPath), encoding)
  const lines = content.split('\n')

  // Apply offset and limit
  const offset = (args.offset || 1) - 1 // Convert to 0-based
  const limit = args.limit || DEFAULT_READ_LIMIT

  if (offset < 0 || offset >= lines.length) {
    throw new Error(`Invalid offset: ${offset + 1}. File has ${lines.length} lines.`)
  }

  const selectedLines = lines.slice(offset, offset + limit)

  // Format output with line numbers and truncate long lines
  const output: string[] = []
  const relativePath = path.relative(baseDir, validPath)

  output.push(`File: ${relativePath}`)
  if (offset > 0 || limit < lines.length) {
    output.push(`Lines ${offset + 1} to ${Math.min(offset + limit, lines.length)} of ${lines.length}`)
  }
  output.push('')

  selectedLines.forEach((line, index) => {
    const lineNumber = offset + index + 1
    const truncatedLine =
      line.length > MAX_LINE_LENGTH ? line.substring(0, clampSurrogateBoundary(line, MAX_LINE_LENGTH)) + '...' : line
    output.push(`${lineNumber.toString().padStart(6)}\t${truncatedLine}`)
  })

  if (offset + limit < lines.length) {
    output.push('')
    output.push(`(${lines.length - (offset + limit)} more lines not shown)`)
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
