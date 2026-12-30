import { fileURLToPath } from 'node:url'

import { inputRequired, McpServer } from '@modelcontextprotocol/server'
import * as z from 'zod'

import type { GitHubAdapter } from './githubAdapter'

const inputSchema = z.strictObject({ number: z.int32().positive() })
const workspace = z.object({ roots: z.tuple([z.object({ uri: z.url({ protocol: /^file$/ }) })]) })

export function createReviewServer(adapter: GitHubAdapter, version: string) {
  const server = new McpServer({ name: 'github-review', version })
  server.registerTool(
    'get_pull_request',
    {
      description: 'Read the number, title and state of a pull request in the current workspace.',
      inputSchema
    },
    async ({ number }, { mcpReq }) => {
      const { signal, inputResponses } = mcpReq
      signal.throwIfAborted()
      if (!inputResponses) return inputRequired({ inputRequests: { workspace: inputRequired.listRoots() } })
      try {
        const { roots } = workspace.parse(inputResponses.workspace)
        const review = await adapter.getWorkspacePullRequest(fileURLToPath(roots[0].uri), number, signal)
        return { content: [{ type: 'text', text: JSON.stringify(review) }] }
      } catch {
        signal.throwIfAborted()
        // CLI diagnostics can contain private repository, path and account details.
        throw new Error('Cannot verify this pull request in the current workspace and GitHub account.')
      }
    }
  )
  return server
}
