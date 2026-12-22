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
      name: CHERRY_MCP_SERVER.IMAGE_GENERATION,
      tools: [GENERATE_IMAGE_TOOL_NAME],
      instructions:
        'Use generate_image for image creation. If no painting model is configured, relay the setup message instead of claiming success.'
    }
  ]
} as const
