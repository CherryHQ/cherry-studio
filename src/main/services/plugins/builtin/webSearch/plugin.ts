import { WEB_SEARCH_TOOL_NAME, WEB_FETCH_TOOL_NAME } from '@shared/ai/builtinTools'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

import type { GuidanceContext } from '../guidance'
import { PICTURE_INSTRUCTIONS } from './pictureInstructions'

const lookups = [WEB_SEARCH_TOOL_NAME, WEB_FETCH_TOOL_NAME] as const

export const webPlugin = {
  id: 'builtin.web-search',
  aiSdk: ['createWebFetchToolEntry', 'createWebSearchToolEntry'],
  dateContext: buildWebSearchDateContext,
  displayName: 'Web Search',
  skills: ['cherry-web-search'],
  runtimeOnly: true,
  mcp: {
    register: 'registerWebTools',
    name: CHERRY_MCP_SERVER.CHERRY_TOOLS,
    tools: lookups,
    citations: lookups,
    guidance: {
      key: 'pictures',
      render: ({ referenceTool, channelLinked, webSearchEnabled }: GuidanceContext) =>
        !channelLinked &&
        (webSearchEnabled || lookups.some((tool) => referenceTool?.(CHERRY_MCP_SERVER.CHERRY_TOOLS, tool)))
          ? PICTURE_INSTRUCTIONS
          : undefined
    },
    instructions:
      'Use web_search for public sources and web_fetch for selected pages. See cherry-web-search for research workflows.'
  }
} as const

function buildWebSearchDateContext(now: Date): string {
  const year = now.getFullYear()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `<current-date>${year}-${month}-${day}</current-date>\nInterpret relative dates such as today, this month, and the last 30 days from this date. Do not substitute dates remembered from training or earlier conversation turns.`
}
