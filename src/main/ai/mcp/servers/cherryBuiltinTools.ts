/**
 * In-process `cherry-tools` MCP server exposing Cherry Studio's builtin tools to agent runtimes.
 *
 * Wraps the same `webLookup` / painting cores the AI-SDK builtin tools use, so the
 * agent's web search/fetch and image generation run identical logic against the user's
 * configured `WebSearchService` provider and painting model. Claude calls these tools as
 * `mcp__cherry-tools__web_search`, `…__web_fetch`, `…__report_artifacts`, and
 * `…__generate_image`.
 *
 * Domain tools that act on behalf of the session's agent live in sibling providers this
 * server merely registers — it stays unaware of their domain logic:
 * - {@link registerAutonomyTools} (`…__cron`, `…__notify`, `…__config`, `…__session_*`) —
 *   schedules, notifies, delegates, and self-configures the agent.
 * - {@link registerKnowledgeTools} (`…__kb_search`, `…__kb_read`, `…__kb_list`,
 *   `…__kb_manage`) — owns knowledge-base exposure and per-call scope authorization.
 * - {@link registerCliTools} (`…__cli_list`, `…__cli_search`, `…__cli_install`) —
 *   delegates live discovery and approved installation to BinaryManager.
 * - {@link registerDocumentTools} (`…__to_markdown`) — converts workspace, agent-data, and
 *   session-attachment documents with Cherry's bundled converter and writes agent-private
 *   temporary Markdown.
 *
 * The factory runs once per connection, so runtime-dependent tool surfaces (the painting
 * model's generate_image schema, kb_* visibility, notify recipients) are decided there.
 */

import path from 'node:path'

import type { ImageContent } from '@modelcontextprotocol/server'
import { McpServer } from '@modelcontextprotocol/server'

import { application } from '@application'
import { genUiInputSchema } from '@cherrystudio/gen-ui-protocol'
import { loggerService } from '@logger'
import { resolveWorkspaceFile } from '@main/ai/channels'
import { EventsServerExtension } from '@main/ai/mcp/extensions/events'
import { InMemoryTaskStore, TasksServerExtension } from '@main/ai/mcp/extensions/tasks'
import { MCP_ALWAYS_LOAD_META_KEY } from '@main/ai/mcp/mcpToolLoading'
import { type CherryDocumentContext, registerDocumentTools } from '@main/ai/mcp/servers/cherryDocumentTools'
import { cherryInternalEventBus } from '@main/ai/mcp/servers/cherryInternalEvents'
import { modelOutputToMcpResult } from '@main/ai/mcp/toolResult'
import { listAgentSessionAttachments } from '@main/ai/messages/agentSessionAttachments'
import { buildGenerateImageToolSchema, type GenerateImageToolInput } from '@main/ai/tools/generateImageTool'
import {
  describeGenUiIssues,
  GEN_UI_RENDERED_NOTE,
  GEN_UI_TOOL_DESCRIPTION,
  GEN_UI_TOOL_NAME
} from '@main/ai/tools/genUi'
import {
  fileEntryImageReader,
  ImageReferenceError,
  GENERATE_IMAGE_DESCRIPTION,
  generateImageFromPrompt,
  isPaintingError,
  paintingModelOutput,
  resolveConfiguredPaintingModel
} from '@main/ai/tools/painting'
import {
  fetchWeb,
  searchWeb,
  WEB_FETCH_DESCRIPTION,
  WEB_SEARCH_DESCRIPTION,
  webLookupModelOutput
} from '@main/ai/tools/webLookup'
import { isOutsidePath, realpath } from '@main/utils/file'
import {
  GENERATE_IMAGE_TOOL_NAME,
  REPORT_ARTIFACTS_DESCRIPTION,
  REPORT_ARTIFACTS_TOOL_NAME,
  reportArtifactsInputSchema,
  WEB_FETCH_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
  webFetchInputSchema,
  webSearchInputSchema
} from '@shared/ai/builtinTools'
import { AbsoluteFilePathSchema } from '@shared/types/file'

import { type AutonomyToolsContext, registerAutonomyTools } from './cherryAutonomyTools'
import { registerCliTools } from './cherryCliTools'
import { type KnowledgeToolsContext, registerKnowledgeTools } from './cherryKnowledgeTools'
import { recordReportedArtifacts, type ReportArtifactsContext } from './cherryReportArtifacts'

export type CherryToolsOptions = AutonomyToolsContext &
  KnowledgeToolsContext &
  CherryDocumentContext & {
    /** Offer `render_ui`; see `resolveAgentMcpToolExposure`. */
    genUiEnabled?: boolean
  }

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

async function resolveSessionImageReaders(
  context: CherryDocumentContext,
  generated: ReadonlySet<string>,
  refs: readonly string[]
) {
  const attachments = listAgentSessionAttachments(context.sessionId)
  const files = application.get('FileManager')
  return Promise.all(
    refs.map(async (ref) => {
      const attachment = attachments.find((a) => a.handle === ref || a.fileEntryId === ref)
      if (attachment) return fileEntryImageReader(attachment.fileEntryId)
      if (generated.has(ref)) return fileEntryImageReader(ref)
      const named = attachments.filter((a) => a.displayName === ref)
      if (named.length > 1)
        throw new ImageReferenceError(
          'Multiple attachments have this name. Use an attachment handle or path. Do not retry without images.'
        )
      if (named.length === 1) return fileEntryImageReader(named[0].fileEntryId)

      const target = await realpath(AbsoluteFilePathSchema.parse(path.resolve(context.workspacePath, ref)))
      for (const root of [context.workspacePath, context.agentDataPath]) {
        const canonical = await realpath(AbsoluteFilePathSchema.parse(root)).catch(() => null)
        // isSameOrInside folds case on macOS even on case-sensitive volumes.
        if (canonical && !isOutsidePath(path.relative(canonical, target))) {
          return async () => {
            const file = await resolveWorkspaceFile(canonical, target)
            return { content: file.data, mime: file.media_type }
          }
        }
      }
      for (const { fileEntryId } of attachments) {
        const physical = await realpath(files.getPhysicalPath(fileEntryId)).catch(() => null)
        if (physical === target) return fileEntryImageReader(fileEntryId)
      }
      throw new Error('Unauthorized image reference')
    })
  )
}

function registerBuiltinTools(
  server: McpServer,
  context: ReportArtifactsContext & CherryDocumentContext,
  tasks?: TasksServerExtension
): void {
  server.registerTool(
    WEB_SEARCH_TOOL_NAME,
    { description: WEB_SEARCH_DESCRIPTION, inputSchema: webSearchInputSchema },
    async ({ query }, ctx) => modelOutputToMcpResult(webLookupModelOutput(await searchWeb(query, ctx.mcpReq.signal)))
  )
  server.registerTool(
    WEB_FETCH_TOOL_NAME,
    { description: WEB_FETCH_DESCRIPTION, inputSchema: webFetchInputSchema },
    async ({ urls }, ctx) => modelOutputToMcpResult(webLookupModelOutput(await fetchWeb(urls, ctx.mcpReq.signal)))
  )
  // The model reports its final deliverable file(s). The tool *input* feeds the renderer artifacts
  // card; the handler indexes them for the Agent's Outputs and confirms.
  server.registerTool(
    REPORT_ARTIFACTS_TOOL_NAME,
    { description: REPORT_ARTIFACTS_DESCRIPTION, inputSchema: reportArtifactsInputSchema },
    ({ artifacts }) => {
      recordReportedArtifacts(context, { artifacts })
      return { content: [{ type: 'text', text: `Recorded ${artifacts.length} artifact(s).` }] }
    }
  )

  const generatedImageIds = new Set<string>()
  server.registerTool(
    GENERATE_IMAGE_TOOL_NAME,
    {
      description: GENERATE_IMAGE_DESCRIPTION,
      // Standard Schema lets validation use the current model even if the client cached its tool list.
      inputSchema: {
        get '~standard'() {
          const model = resolveConfiguredPaintingModel()
          return buildGenerateImageToolSchema(model?.support, {
            reconfigurable: true,
            acceptsImageInputs: model?.acceptsImageInputs
          })['~standard']
        }
      }
    },
    async (input, ctx) => {
      const execute = async (signal: AbortSignal) => {
        const result = await generateImageFromPrompt(
          input as GenerateImageToolInput,
          signal,
          resolveConfiguredPaintingModel(),
          (refs) => resolveSessionImageReaders(context, generatedImageIds, refs)
        )
        if (!isPaintingError(result)) {
          for (const file of result) generatedImageIds.add(file.id)
        }
        const text = paintingModelOutput(result).value
        // On failure `result` is the model-facing note — text only, no image to attach.
        const images = isPaintingError(result) ? [] : await readGeneratedImages(result, signal)
        return {
          content: [{ type: 'text' as const, text }, ...images],
          ...(isPaintingError(result) && input.image_ids ? { isError: true } : {})
        }
      }
      if (!tasks) return execute(ctx.mcpReq.signal)
      return tasks.runAsTaskIfSupported(
        ctx,
        { pollIntervalMs: 1_500, ttlMs: 10 * 60_000, statusMessage: 'Generating image...' },
        (handle) => execute(handle?.signal ?? ctx.mcpReq.signal)
      )
    }
  )
}

function registerGenUiTool(server: McpServer): void {
  server.registerTool(
    GEN_UI_TOOL_NAME,
    {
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

const sharedCherryBuiltinTaskStore = new InMemoryTaskStore()

/** Process-scoped SEP-2663 store shared by in-process cherry-tools connections so detached tasks survive session close. */
export function getCherryBuiltinTaskStore(): InMemoryTaskStore {
  return sharedCherryBuiltinTaskStore
}

export function closeCherryBuiltinTaskStore(): void {
  sharedCherryBuiltinTaskStore.close()
}

export function createCherryToolsServer(options: CherryToolsOptions): McpServer {
  const tasksExtension = new TasksServerExtension(sharedCherryBuiltinTaskStore)
  const eventsExtension = new EventsServerExtension(cherryInternalEventBus)
  const server = new McpServer(
    { name: 'cherry-tools', version: '1.0.0' },
    { extensions: [tasksExtension, eventsExtension] }
  )
  const prevOnClose = server.server.onclose
  server.server.onclose = () => {
    eventsExtension.close()
    prevOnClose?.()
  }
  registerBuiltinTools(server, options, tasksExtension)
  if (options.genUiEnabled) registerGenUiTool(server)
  registerKnowledgeTools(server, options)
  registerAutonomyTools(server, options, tasksExtension)
  registerCliTools(server)
  registerDocumentTools(server, options, tasksExtension)
  return server
}
