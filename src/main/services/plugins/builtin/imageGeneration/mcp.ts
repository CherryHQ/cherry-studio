import type { ImageContent } from '@modelcontextprotocol/server'
import type { McpServer } from '@modelcontextprotocol/server'

import { application } from '@application'
import { loggerService } from '@logger'
import type { TasksServerExtension } from '@main/ai/mcp/extensions/tasks'
import type { CherryToolsOptions } from '@main/ai/mcp/servers/cherryBuiltinTools'
import { buildGenerateImageToolSchema, type GenerateImageToolInput } from '@main/ai/tools/generateImageTool'
import {
  GENERATE_IMAGE_TITLE,
  GENERATE_IMAGE_DESCRIPTION,
  generateImageFromPrompt,
  isPaintingError,
  paintingModelOutput,
  resolveConfiguredPaintingModel
} from '@main/ai/tools/painting'
import { assertPluginEnabled, imagePlugin } from '@main/services/plugins/builtinAgentPlugins'
import { GENERATE_IMAGE_TOOL_NAME } from '@shared/ai/builtinTools'

const logger = loggerService.withContext('McpServer:CherryBuiltinTools')

/**
 * Read the just-persisted generated images back as base64 image content blocks. Unlike the AI-SDK
 * builtin (whose renderer resolves the returned FileEntry ids to `file://` URLs), MCP tool results
 * only carry `content[]` to the agent renderer — the structured id array is dropped at the SDK
 * boundary — so the picture must ride along as inline base64. A read failure drops that one image
 * rather than failing the whole generation.
 */
async function readGeneratedImages(files: { id: string }[], signal: AbortSignal): Promise<ImageContent[]> {
  const fileManager = application.get('FileManager')
  const blocks: ImageContent[] = []
  for (const file of files) {
    if (signal.aborted) break
    try {
      const { content, mime } = await fileManager.read(file.id, { encoding: 'base64' })
      blocks.push({ type: 'image', data: content, mimeType: mime })
    } catch (error) {
      logger.warn('Failed to read generated image for inline rendering', { id: file.id, error })
    }
  }
  return blocks
}

export function registerImageTool(server: McpServer, _options: CherryToolsOptions, tasks: TasksServerExtension) {
  // The tool schema is fixed at registration, but the painting model itself re-resolves on every
  // call: omitting the captured model lets `generateImageFromPrompt` read the current preference,
  // so a model picked after the session started is honored without recreating the session.
  const configuredModel = resolveConfiguredPaintingModel()
  server.registerTool(
    GENERATE_IMAGE_TOOL_NAME,
    {
      title: GENERATE_IMAGE_TITLE,
      description: GENERATE_IMAGE_DESCRIPTION,
      inputSchema: buildGenerateImageToolSchema(configuredModel?.support, { reconfigurable: true })
    },
    async (input, ctx) => {
      const execute = async (signal: AbortSignal) => {
        assertPluginEnabled(imagePlugin)
        const result = await generateImageFromPrompt(input as GenerateImageToolInput, signal)
        const text = paintingModelOutput(result).value
        // On failure `result` is the model-facing note — text only, no image to attach.
        const images = isPaintingError(result) ? [] : await readGeneratedImages(result, signal)
        return { content: [{ type: 'text' as const, text }, ...images] }
      }
      return tasks.runAsTaskIfSupported(
        ctx,
        { pollIntervalMs: 1_500, ttlMs: 10 * 60_000, statusMessage: 'Generating image...' },
        (handle) => execute(handle?.signal ?? ctx.mcpReq.signal)
      )
    }
  )
}
