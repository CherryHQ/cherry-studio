import type { CallToolResult, McpServer } from '@modelcontextprotocol/server'

import { loggerService } from '@logger'
import { listAgentSessionAttachments } from '@main/ai/messages/agentSessionAttachments'
import type { FileAttachmentRef } from '@main/ai/messages/attachmentTypes'
import {
  liveCoordinatedAttachments,
  liveCoordinatorDeliveryId,
  withLiveCoordinatorAttachmentSnapshot
} from '@main/ai/messages/coordinatorAttachments'
import { getLiveCoordinatorToolScope } from '@main/ai/runtime/piDurable/durableCoordinatorToolScope'
import {
  READ_FILE_TITLE,
  READ_FILE_DESCRIPTION,
  readFile,
  readFileModelOutput
} from '@main/ai/tools/adapters/aiSdk/builtin/ReadFileTool'
import {
  MOVE_TO_TRASH_DESCRIPTION,
  MOVE_TO_TRASH_TOOL_NAME,
  moveToTrashInputSchema,
  moveWorkspaceItemToTrash
} from '@main/ai/tools/moveToTrash'
import {
  SAVE_ATTACHMENT_DESCRIPTION,
  SAVE_ATTACHMENT_TOOL_NAME,
  resolveAttachment,
  saveAttachmentInputSchema,
  saveAttachmentToWorkspace
} from '@main/ai/tools/saveAttachment'
import { isAbortError } from '@main/utils/error'
import { READ_FILE_TOOL_NAME, readFileInputSchema } from '@shared/ai/builtinTools'
import type { AgentWorkspaceType } from '@shared/data/api/schemas/agentWorkspaces'

const logger = loggerService.withContext('McpServer:AssistantFileTools')

interface AssistantFileToolContext {
  sessionId: string
  workspacePath: string
  workspaceType: AgentWorkspaceType
  coordinator?: boolean
}

const MAX_FAILURE_TEXT = 500

/** Surface an actionable reason without control characters or unbounded log text. */
function failureText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const sanitized = Array.from(message, (char) => {
    const code = char.charCodeAt(0)
    return code < 0x20 || code === 0x7f ? ' ' : char
  })
    .join('')
    .trim()
  return sanitized ? sanitized.slice(0, MAX_FAILURE_TEXT) : 'Tool execution failed'
}

async function runTool(
  name: string,
  signal: AbortSignal,
  run: () => Promise<unknown>,
  coordinated = false
): Promise<CallToolResult> {
  try {
    const value = await run()
    return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] }
  } catch (error) {
    if (signal.aborted || isAbortError(error)) throw error
    logger.error(`Tool error: ${name}`, error instanceof Error ? error : { error: String(error) })
    return {
      content: [{ type: 'text', text: coordinated ? 'Attachment is unavailable' : failureText(error) }],
      isError: true
    }
  }
}

export function registerAssistantFileTools(server: McpServer, context: AssistantFileToolContext): void {
  // A coordinator without a live input must never fall back to its conversation history.
  const coordinated = () =>
    Boolean(
      context.coordinator ||
      getLiveCoordinatorToolScope(context.sessionId) ||
      liveCoordinatorDeliveryId(context.sessionId)
    )

  server.registerTool(
    READ_FILE_TOOL_NAME,
    { title: READ_FILE_TITLE, description: READ_FILE_DESCRIPTION, inputSchema: readFileInputSchema },
    async (input, ctx) => {
      const managed = coordinated()
      return runTool(
        READ_FILE_TOOL_NAME,
        ctx.mcpReq.signal,
        async () => {
          const signal = ctx.mcpReq.signal
          const live = await liveCoordinatedAttachments(context.sessionId, {
            reference: input.filename,
            access: 'read'
          })
          let attachments = live ?? (managed ? [] : listAgentSessionAttachments(context.sessionId))
          const selected = live?.find(({ handle }) => handle === input.filename)
          if (managed && !selected) {
            // readFile only opens exact handles. A name match supplies its retry suggestion.
            const hints = await liveCoordinatedAttachments(context.sessionId, {
              reference: input.filename,
              allowDisplayName: 'hint',
              access: 'read'
            })
            if (!hints?.length || hints[0].handle === input.filename) throw new Error('Attachment is unavailable')
            attachments = hints
          }
          const result = selected?.readCurrent
            ? await withLiveCoordinatorAttachmentSnapshot(context.sessionId, selected, signal, (snapshot) =>
                readFile(input, { attachments: [snapshot] }, signal)
              )
            : await readFile(input, { attachments }, signal)
          if (selected?.upload) await selected.upload.assertCurrent()
          else if (selected) {
            const current = await liveCoordinatedAttachments(context.sessionId, {
              reference: selected.handle,
              access: 'read'
            })
            if (!current?.some((ref) => ref.fileEntryId === selected.fileEntryId))
              throw new Error('Attachment is unavailable')
          }
          const output = readFileModelOutput(result)
          if (output.type !== 'text') throw new Error('read_file returned an unexpected output type')
          return output.value
        },
        managed
      )
    }
  )

  server.registerTool(
    SAVE_ATTACHMENT_TOOL_NAME,
    { title: 'Save attachment', description: SAVE_ATTACHMENT_DESCRIPTION, inputSchema: saveAttachmentInputSchema },
    async (input, ctx) => {
      const managed = coordinated()
      return runTool(
        SAVE_ATTACHMENT_TOOL_NAME,
        ctx.mcpReq.signal,
        async () => {
          const signal = ctx.mcpReq.signal
          const live = await liveCoordinatedAttachments(context.sessionId, {
            reference: input.filename,
            allowDisplayName: 'resolve',
            access: 'save'
          })
          const selected = live && resolveAttachment(live, input.filename)
          const assertSource = async ({ fileEntryId, handle }: FileAttachmentRef) => {
            const current = await liveCoordinatedAttachments(context.sessionId, { reference: handle, access: 'save' })
            if (!current?.some((ref) => ref.fileEntryId === fileEntryId)) throw new Error('Attachment is unavailable')
          }
          if (selected?.readCurrent) {
            return withLiveCoordinatorAttachmentSnapshot(context.sessionId, selected, signal, (snapshot) =>
              saveAttachmentToWorkspace(context.workspacePath, input, [snapshot], signal, () => assertSource(selected))
            )
          }
          return saveAttachmentToWorkspace(
            context.workspacePath,
            input,
            live ?? (managed ? [] : listAgentSessionAttachments(context.sessionId)),
            signal,
            ...(live ? [assertSource] : [])
          )
        },
        managed
      )
    }
  )

  server.registerTool(
    MOVE_TO_TRASH_TOOL_NAME,
    { title: 'Move to trash', description: MOVE_TO_TRASH_DESCRIPTION, inputSchema: moveToTrashInputSchema },
    async (input, ctx) =>
      runTool(MOVE_TO_TRASH_TOOL_NAME, ctx.mcpReq.signal, () =>
        moveWorkspaceItemToTrash(context.workspacePath, input, ctx.mcpReq.signal, context.workspaceType)
      )
  )
}
