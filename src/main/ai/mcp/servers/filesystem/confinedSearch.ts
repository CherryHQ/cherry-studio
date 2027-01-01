import type { CallToolResult } from '@modelcontextprotocol/server'

import { handleGlobTool, handleGrepTool, handleLsTool } from './tools'

/**
 * The server's searches for hosts that authorize the target themselves. `target` is an absolute path and also the
 * containment root, so a symlink below it cannot lead the search elsewhere.
 */
export const confinedSearch = {
  grep: async (target: string, args: { pattern: string; include?: string }, signal?: AbortSignal) =>
    resultText(await handleGrepTool({ ...args, path: target }, target, signal)),
  glob: async (target: string, args: { pattern: string }, signal?: AbortSignal) =>
    resultText(
      await handleGlobTool({ ...args, path: target }, target, signal, { followSymlinks: false, hidden: false })
    ),
  ls: async (target: string, args: { recursive?: boolean }) =>
    resultText(await handleLsTool({ ...args, path: target }, target))
}

function resultText({ content }: CallToolResult): string {
  return content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n')
}
