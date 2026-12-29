import * as z from 'zod'

import type { PluginMcpServer } from '@cherrystudio/plugin-sdk/server'

import type { GitHubAdapter } from './githubAdapter'

const input = z.strictObject({ number: z.int32().positive() })
const tool = {
  name: 'get_pull_request',
  description: 'Read the number, title and state of a pull request in the current workspace.',
  inputSchema: { ...z.toJSONSchema(input), type: 'object' as const }
}

export function createReviewServer(adapter: GitHubAdapter): PluginMcpServer {
  return {
    listTools: () => [tool],
    async callTool(name, args, { workspacePath, signal }) {
      signal.throwIfAborted()
      if (name !== tool.name) throw new Error('Unknown GitHub review tool')
      const { number } = input.parse(args)
      try {
        const review = await adapter.getWorkspacePullRequest(workspacePath, number, signal)
        return { content: [{ type: 'text', text: JSON.stringify(review) }] }
      } catch {
        signal.throwIfAborted()
        // CLI diagnostics can contain private repository, path and account details.
        throw new Error('Cannot verify this pull request in the current workspace and GitHub account.')
      }
    }
  }
}
