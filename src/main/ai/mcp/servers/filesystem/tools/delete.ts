import fs from 'fs/promises'
import path from 'path'

import type { CallToolResult } from '@modelcontextprotocol/server'
import * as z from 'zod'

import { expandHome, logger, validatePathWithRoot } from '../types'

// Schema definition
export const DeleteToolSchema = z.object({
  path: z.string().describe('The path to the file or directory to delete'),
  recursive: z.boolean().optional().describe('For directories, whether to delete recursively (default: false)')
})

// Tool definition with detailed description
export const deleteToolDefinition = {
  description: `Delete a file or directory. Cannot be undone; verify the path, and set recursive for non-empty directories.`,
  inputSchema: DeleteToolSchema
}

// Handler implementation
export async function handleDeleteTool(
  args: z.infer<typeof DeleteToolSchema>,
  baseDir: string | string[]
): Promise<CallToolResult> {
  const targetPath = args.path
  const { validPath, root } = await validatePathWithRoot(targetPath, baseDir)
  const recursive = args.recursive || false

  // validatePath resolves symlinks to their target; deleting a link must remove only the link entry.
  const expandedPath = expandHome(targetPath)
  const firstRoot = Array.isArray(baseDir) ? baseDir[0] : baseDir
  const requestedPath = path.resolve(expandHome(firstRoot), expandedPath)
  if ((await fs.lstat(requestedPath).catch(() => undefined))?.isSymbolicLink()) {
    const parentRoots = path.isAbsolute(expandedPath) ? baseDir : firstRoot
    const { validPath: parentPath, root: linkRoot } = await validatePathWithRoot(
      path.dirname(requestedPath),
      parentRoots
    )
    const linkPath = path.join(parentPath, path.basename(requestedPath))
    try {
      await fs.unlink(linkPath)
    } catch (error: any) {
      throw new Error(`Failed to delete: ${error.message}`)
    }
    logger.info('Path deleted', { path: linkPath, type: 'symlink' })
    return { content: [{ type: 'text', text: `Symlink deleted: ${path.relative(linkRoot, linkPath)}` }] }
  }

  // Check if path exists and get stats
  let stats
  try {
    stats = await fs.stat(validPath)
  } catch (error: any) {
    if (error.code === 'ENOENT') {
      throw new Error(`Path not found: ${targetPath}`)
    }
    throw error
  }

  const isDirectory = stats.isDirectory()
  const relativePath = path.relative(root, validPath)

  // Perform deletion
  try {
    if (isDirectory) {
      if (recursive) {
        // Delete directory recursively
        await fs.rm(validPath, { recursive: true, force: true })
      } else {
        // Try to delete empty directory
        await fs.rmdir(validPath)
      }
    } else {
      // Delete file
      await fs.unlink(validPath)
    }
  } catch (error: any) {
    if (error.code === 'ENOTEMPTY') {
      throw new Error(`Directory not empty: ${targetPath}. Use recursive=true to delete non-empty directories.`)
    }
    throw new Error(`Failed to delete: ${error.message}`)
  }

  // Log the operation
  logger.info('Path deleted', {
    path: validPath,
    type: isDirectory ? 'directory' : 'file',
    recursive: isDirectory ? recursive : undefined
  })

  // Format output
  const itemType = isDirectory ? 'Directory' : 'File'
  const recursiveNote = isDirectory && recursive ? ' (recursive)' : ''

  return {
    content: [
      {
        type: 'text',
        text: `${itemType} deleted${recursiveNote}: ${relativePath}`
      }
    ]
  }
}
