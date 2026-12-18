import { GENERATE_IMAGE_TOOL_NAME } from '@shared/ai/builtinTools'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

export const imagePlugin = {
  id: 'builtin.image-generation',
  aiSdk: ['createGenerateImageToolEntry'],
  displayName: 'Image Generation',
  skills: [],
  runtimeOnly: false,
  mcpServers: [
    {
      key: 'mcp',
      promptTools: [GENERATE_IMAGE_TOOL_NAME],
      register: 'registerImageTool',
      name: CHERRY_MCP_SERVER.CHERRY_TOOLS,
      tools: [GENERATE_IMAGE_TOOL_NAME],
      instructions:
        'Use generate_image for image creation. If no painting model is configured, relay the setup message instead of claiming success.'
    }
  ]
} as const
