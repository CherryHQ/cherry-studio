import { registerCliTools } from '@main/ai/mcp/servers/cherryCliTools'
import { registerDocumentTools } from '@main/ai/mcp/servers/cherryDocumentTools'
import { registerKnowledgeTools } from '@main/ai/mcp/servers/cherryKnowledgeTools'

import { registerArtifacts } from './artifacts/mcp'
import { registerImageTool } from './imageGeneration/mcp'
import { registerWebTools } from './webSearch/mcp'

// Only the connection factory loads executable providers. Catalog and preference readers use metadata alone.
export const cherryToolProviders = {
  registerArtifacts,
  registerDocumentTools,
  registerImageTool,
  registerWebTools,
  registerKnowledgeTools,
  registerCliTools
}
