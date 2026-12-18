import { GEN_UI_TOOL_NAME } from '@cherrystudio/gen-ui-protocol'
import { buildGenUiGuidance } from '@main/ai/tools/genUi'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

import type { GuidanceContext } from '../guidance'

export const genUiPlugin = {
  id: 'builtin.gen-ui' as const,
  aiSdk: ['createGenUiToolEntry'] as const,
  displayName: 'Gen UI',
  preference: 'chat.gen_ui.enabled' as const,
  skills: [],
  runtimeOnly: false,
  mcp: {
    register: 'registerGenUiTool' as const,
    name: CHERRY_MCP_SERVER.CHERRY_TOOLS,
    tools: [GEN_UI_TOOL_NAME] as const,
    guidance: {
      key: 'gen_ui' as const,
      render: ({ genUiTool, askTool }: GuidanceContext) => genUiTool && buildGenUiGuidance(genUiTool, askTool)
    }
  }
}
