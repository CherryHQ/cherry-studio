import fs from 'fs/promises'
import { isUtf8 } from 'node:buffer'
import path from 'path'

import type { CallToolResult } from '@modelcontextprotocol/server'
import * as z from 'zod'

import { getRelativePath, logger, replaceWithFuzzyMatch, validatePath } from '../types'

// Schema definition
export const EditToolSchema = z.object({
  file_path: z.string().describe('The path to the file to modify'),
  old_string: z.string().describe('The text to replace'),
  new_string: z.string().describe('The text to replace it with'),
  replace_all: z.boolean().optional().default(false).describe('Replace all occurrences of old_string (default false)')
})

// Tool definition with detailed description
export const editToolDefinition = {
  title: 'Edit file',
  description: `Replace an exact string in a UTF-8 workspace text file. Read it first; old_string must be unique unless replace_all.`,
  inputSchema: EditToolSchema
}

// Handler implementation
export async function handleEditTool(
  args: z.infer<typeof EditToolSchema>,
  baseDirs: readonly string[]
): Promise<CallToolResult> {
  const { file_path: filePath, old_string: oldString, new_string: newString, replace_all: replaceAll } = args

  // Validate path
  const validPath = await validatePath(filePath, baseDirs)

  // Check if file exists
  try {
    const stats = await fs.stat(validPath)
    if (!stats.isFile()) {
      throw new Error(`Path is not a file: ${filePath}`)
    }
  } catch (error: any) {
    if (error.code === 'ENOENT') {
      // If old_string is empty, this is a create new file operation
      if (oldString === '') {
        // Create parent directory if needed
        const parentDir = path.dirname(validPath)
        await fs.mkdir(parentDir, { recursive: true })

        // Write the new content
        await fs.writeFile(validPath, newString, 'utf-8')

        logger.info('File created', { path: validPath })

        const relativePath = await getRelativePath(validPath, baseDirs)
        return {
          content: [
            {
              type: 'text',
              text: `Created new file: ${relativePath}\nLines: ${newString.split('\n').length}`
            }
          ]
        }
      }
      throw new Error(`File not found: ${filePath}`)
    }
    throw error
  }

  // Read current content
  const bytes = await fs.readFile(validPath)

  // Handle special case: old_string is empty (create file with content)
  if (oldString === '') {
    await fs.writeFile(validPath, newString, 'utf-8')

    logger.info('File overwritten', { path: validPath })

    const relativePath = await getRelativePath(validPath, baseDirs)
    return {
      content: [
        {
          type: 'text',
          text: `Overwrote file: ${relativePath}\nLines: ${newString.split('\n').length}`
        }
      ]
    }
  }

  if (!isUtf8(bytes) || bytes.includes(0)) {
    throw new Error(`Cannot partially edit ${filePath}: expected UTF-8 text without NUL bytes.`)
  }
  const content = bytes.toString('utf8')
  const newContent = replaceWithFuzzyMatch(content, oldString, newString, replaceAll)

  // Write the modified content
  await fs.writeFile(validPath, newContent, 'utf-8')

  logger.info('File edited', {
    path: validPath,
    replaceAll
  })

  // Generate a simple diff summary
  const oldLines = content.split('\n').length
  const newLines = newContent.split('\n').length
  const lineDiff = newLines - oldLines

  const relativePath = await getRelativePath(validPath, baseDirs)
  let diffSummary = `Edited: ${relativePath}`
  if (lineDiff > 0) {
    diffSummary += `\n+${lineDiff} lines`
  } else if (lineDiff < 0) {
    diffSummary += `\n${lineDiff} lines`
  }

  return {
    content: [
      {
        type: 'text',
        text: diffSummary
      }
    ]
  }
}
