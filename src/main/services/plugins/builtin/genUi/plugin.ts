import { GEN_UI_TOOL_NAME } from '@cherrystudio/gen-ui-protocol'
import { buildGenUiGuidance } from '@main/ai/tools/genUi'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

import type { GuidanceContext } from '../guidance'

export const genUiMcp = {
  key: 'mcp',
  register: 'registerGenUiTool',
  name: CHERRY_MCP_SERVER.CHERRY_TOOLS,
  tools: [GEN_UI_TOOL_NAME],
  guidance: {
    key: 'gen_ui',
    render: ({ genUiTool, askTool }: GuidanceContext) => genUiTool && buildGenUiGuidance(genUiTool, askTool)
  }
} as const

export const genUiPlugin = {
  id: 'builtin.gen-ui',
  aiSdk: ['createGenUiToolEntry'],
  displayName: 'Gen UI',
  preference: 'chat.gen_ui.enabled',
  skills: [],
  runtimeOnly: false,
  mcpServers: [genUiMcp]
} as const
