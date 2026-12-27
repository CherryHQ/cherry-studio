import type { McpServer } from '@modelcontextprotocol/server'

import { genUiInputSchema } from '@cherrystudio/gen-ui-protocol'
import { MCP_ALWAYS_LOAD_META_KEY } from '@main/ai/mcp/mcpToolLoading'
import {
  describeGenUiIssues,
  GEN_UI_RENDERED_NOTE,
  GEN_UI_TOOL_TITLE,
  GEN_UI_TOOL_DESCRIPTION,
  GEN_UI_TOOL_NAME
} from '@main/ai/tools/genUi'

export function registerGenUiTool(server: McpServer): void {
  server.registerTool(
    GEN_UI_TOOL_NAME,
    {
      title: GEN_UI_TOOL_TITLE,
      description: GEN_UI_TOOL_DESCRIPTION,
      inputSchema: genUiInputSchema,
      // A model seldom calls a tool unasked when it must search for it first, so this one stays out of tool search.
      _meta: { [MCP_ALWAYS_LOAD_META_KEY]: true }
    },
    (input) => {
      const issues = describeGenUiIssues(input, { localImages: true })
      return { content: [{ type: 'text', text: issues ?? GEN_UI_RENDERED_NOTE }], isError: issues !== undefined }
    }
  )
}
