import { getToolName, isDataUIPart, isToolUIPart } from 'ai'

import {
  getTaskActiveText,
  getTaskId,
  getTaskTitle,
  isDeletedTaskStatus,
  isTaskRecord,
  normalizeTaskStatus
} from '@renderer/components/chat/messages/tools/agent'
import {
  type AgentToolOutput,
  AgentToolsType,
  isBackgroundAgentOutput
} from '@renderer/components/chat/messages/tools/shared/agentToolTypes'
import {
  getPartParentToolCallId,
  hasPartParentToolCallId,
  stripPartParentToolMetadata
} from '@renderer/components/chat/messages/tools/toolParentMetadata'
import { getCanonicalToolName, isSubagentCanonicalTool } from '@renderer/components/chat/messages/tools/toolResponse'
import { type MessagePartRows, messagePartsAt, messagePartEntries } from '@renderer/utils/message/messagePartRows'
import type { AgentSessionTaskEvents } from '@shared/ai/agentSessionBackgroundTasks'
import { REPORT_ARTIFACTS_TOOL_NAME, reportArtifactsInputSchema } from '@shared/ai/builtinTools'
import { type DeferredToolResultRef, isDeferredToolOutput } from '@shared/ai/transport'
import type { CherryMessagePart, CherryUIMessage } from '@shared/data/types/message'
import { type AgentTaskEventPartData, readCherryCallMeta, readCherryMeta } from '@shared/data/types/uiParts'

export interface AgentToolFlowOpenInput {
  toolCallId: string
  toolName?: string
  title?: string
}

export interface AgentToolFlowNode {
  title?: string
  toolCallId: string
  toolName: string
  parentToolCallId?: string
  messageId: string
  partIndex: number
  state?: string
}

export interface AgentToolFlowProjection {
  selectedTool?: AgentToolFlowNode
  toolNodes: AgentToolFlowNode[]
  selectedToolCallIds: Set<string>
  messages: CherryUIMessage[]
  partsByMessageId: Record<string, CherryMessagePart[]>
}

/**
 * An item on the main agent's own plan — written incrementally through the task ledger
 * (`TaskCreate` / `TaskUpdate` / `TaskList`) or as a full-list `TodoWrite` snapshot.
 * Completion is meaningful here, so this is the only list with a done/total ratio.
 */
export interface AgentStatusTask {
  id: string
  title: string
  status: 'pending' | 'in_progress' | 'completed' | 'error'
  activeText?: string
}

/**
 * A process the run spawned — a subagent, shell or workflow — reported through the SDK's task
 * lifecycle events. It either runs or it settles; a done/total ratio over these would be
 * meaningless, which is why they are kept apart from the plan above.
 */
export interface AgentRunTask {
  id: string
  toolUseId?: string
  title: string
  status: 'pending' | 'in_progress' | 'completed' | 'stopped' | 'error'
  activeText?: string
  /** SDK task type, e.g. 'subagent' | 'shell' | 'local_workflow'. */
  taskType?: string
  subagentType?: string
  workflowName?: string
  summary?: string
  lastToolName?: string
  outputFile?: string
  canStop?: boolean
  usage?: AgentTaskEventPartData['usage']
}

/** A final deliverable file the agent declared via the `report_artifacts` tool. */
export interface AgentArtifactFile {
  toolCallId: string
  path: string
  name: string
  description?: string
}

/**
 * Ground truth for "is this run task actually still running". A row's own events cannot answer it:
 * an interrupted turn, a crash or an app restart leaves the last event at `in_progress` forever.
 */
export interface AgentRunLiveness {
  /** Assistant message ids whose own turn is still pending. */
  activeMessageIds: ReadonlySet<string>
  /** Task ids currently present in the runtime's background-task membership snapshot. */
  liveBackgroundTaskIds: ReadonlySet<string>
}

export interface AgentRightPaneStatus {
  tasks: AgentStatusTask[]
  completedTaskCount: number
  totalTaskCount: number
  isTaskPlanActive: boolean
  runTasks: AgentRunTask[]
  artifacts: AgentArtifactFile[]
}

const strippedParentMetadataCache = new WeakMap<object, CherryMessagePart>()
const strippedSubagentMetadataCache = new WeakMap<object, CherryMessagePart>()

function getPartWithoutParentMetadata(part: CherryMessagePart, stripSubagentMessage = false): CherryMessagePart {
  if (typeof part !== 'object' || part === null) {
    return stripPartParentToolMetadata(part, { stripSubagentMessage })
  }
  const cache = stripSubagentMessage ? strippedSubagentMetadataCache : strippedParentMetadataCache
  const cached = cache.get(part)
  if (cached) return cached
  const stripped = stripPartParentToolMetadata(part, { stripSubagentMessage })
  cache.set(part, stripped)
  return stripped
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function getToolCallId(part: CherryMessagePart): string | undefined {
  const toolCallId = (part as unknown as { toolCallId?: unknown }).toolCallId
  return typeof toolCallId === 'string' && toolCallId ? toolCallId : undefined
}

function getToolPartState(part: CherryMessagePart): string | undefined {
  const state = (part as unknown as { state?: unknown }).state
  return typeof state === 'string' ? state : undefined
}

function getToolPartInput(part: CherryMessagePart): unknown {
  return (part as unknown as { input?: unknown }).input
}

function getToolPartOutput(part: CherryMessagePart): unknown {
  const output = (part as unknown as { output?: unknown }).output
  if (isRecord(output) && 'content' in output) return output.content
  return output
}

function getToolNameFromPart(part: CherryMessagePart): string | undefined {
  if (!isToolUIPart(part)) return undefined
  const toolName = getToolName(part)
  return toolName.trim() || undefined
}

function textFromContent(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined
  if (Array.isArray(value)) {
    const text = value
      .map((item) => {
        if (typeof item === 'string') return item
        if (isRecord(item) && typeof item.text === 'string') return item.text
        if (
          isRecord(item) &&
          item.type === 'content' &&
          isRecord(item.content) &&
          typeof item.content.text === 'string'
        ) {
          return item.content.text
        }
        return undefined
      })
      .filter(Boolean)
      .join('\n')
      .trim()
    return text || undefined
  }
  if (!isRecord(value)) return undefined

  for (const key of ['content', 'result', 'message', 'text', 'prompt']) {
    const text = textFromContent(value[key])
    if (text) return text
  }

  const json = JSON.stringify(value, null, 2)
  return json === '{}' ? undefined : json
}

function getToolPromptText(part: CherryMessagePart | undefined): string | undefined {
  if (!part) return undefined
  if (isToolUIPart(part)) {
    const canonical = readCherryCallMeta(part)?.canonicalTool
    if (canonical?.kind === 'subagent') {
      const prompt = textFromContent(canonical.prompt) ?? textFromContent(canonical.description)
      if (prompt) return prompt
    }
  }
  const input = getToolPartInput(part)
  if (typeof input === 'string') return input.trim() || undefined
  if (!isRecord(input)) return undefined

  return textFromContent(input.prompt) ?? textFromContent(input.description)
}

const LEGACY_ASYNC_AGENT_LAUNCH_RECEIPT_PREFIX = 'Async agent launched successfully.'

function isBackgroundAgentLaunchReceipt(output: unknown, text: string | undefined): boolean {
  return (
    isBackgroundAgentOutput(output as AgentToolOutput | undefined) ||
    (text?.startsWith(LEGACY_ASYNC_AGENT_LAUNCH_RECEIPT_PREFIX) ?? false)
  )
}

function createFlowTextMessage(
  id: string,
  role: CherryUIMessage['role'],
  text: string | undefined,
  createdAt: string
): CherryUIMessage | undefined {
  if (!text?.trim()) return undefined
  return {
    id,
    role,
    parts: [{ type: 'text', text }] as CherryMessagePart[],
    metadata: {
      createdAt,
      status: role === 'assistant' ? 'success' : undefined
    }
  }
}

function getStableMessageCreatedAt(message: CherryUIMessage | undefined): string | null {
  const createdAt = (message as unknown as { createdAt?: unknown } | undefined)?.createdAt
  return message?.metadata?.createdAt ?? (typeof createdAt === 'string' ? createdAt : null)
}

function getMessageCreatedAt(message: CherryUIMessage | undefined): string {
  return getStableMessageCreatedAt(message) ?? new Date(0).toISOString()
}

function getOrderedMessageParts(
  messages: CherryUIMessage[],
  partsByMessageId: MessagePartRows
): Array<{ message: CherryUIMessage; parts: CherryMessagePart[] }> {
  const entries = messages.map((message) => ({
    message,
    parts: messagePartsAt(partsByMessageId, message.id) ?? ((message.parts ?? []) as CherryMessagePart[])
  }))
  const seenMessageIds = new Set(messages.map((message) => message.id))

  for (const [messageId, parts] of messagePartEntries(partsByMessageId)) {
    if (seenMessageIds.has(messageId)) continue
    entries.push({
      message: {
        id: messageId,
        role: 'assistant',
        parts,
        metadata: {
          status: 'pending',
          createdAt: new Date(0).toISOString()
        }
      },
      parts
    })
  }

  return entries
}

const PREVIEW_URL_TOOL_NAMES = new Set<string>([
  AgentToolsType.Bash,
  AgentToolsType.BashOutput,
  AgentToolsType.TaskOutput
])
const ANSI_ESCAPE_CHARACTER = String.fromCodePoint(27)
const LOCAL_PREVIEW_URL_PATTERN =
  /https?:\/\/(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\])(?::\d{1,5})?(?:[/?#][^\s<>"'`]*)?/gi
const TRAILING_URL_PUNCTUATION_PATTERN = /[),.;:!?]+$/

export interface AgentPreviewUrlSource {
  createdAt: string | null
  messageId: string
  partIndex: number
}

export interface AgentPreviewUrlFrontier {
  createdAt: string | null
  messageId: string
  partsLength: number
}

export type AgentPreviewUrlCandidate = AgentPreviewUrlSource &
  ({ key: string; type: 'url'; url: string } | { key: string; type: 'deferred'; ref: DeferredToolResultRef })

function extractLatestLocalPreviewUrl(text: string): string | null {
  const matches = text.match(LOCAL_PREVIEW_URL_PATTERN)
  if (!matches?.length) return null

  for (let index = matches.length - 1; index >= 0; index -= 1) {
    const candidate = matches[index].split(ANSI_ESCAPE_CHARACTER, 1)[0].replace(TRAILING_URL_PUNCTUATION_PATTERN, '')
    try {
      const url = new URL(candidate)
      if (url.hostname === '0.0.0.0') url.hostname = 'localhost'
      return url.toString()
    } catch {
      // Keep looking in case an earlier match in the same output is valid.
    }
  }
  return null
}

/** Extracts the last usable loopback URL from one resolved tool output. */
export function findAgentPreviewUrlInOutput(output: unknown): string | null {
  const text = textFromContent(output)
  return text ? extractLatestLocalPreviewUrl(text) : null
}

export function isAgentPreviewPart(part: CherryMessagePart): boolean {
  if (!isToolUIPart(part)) return false
  const name = getCanonicalToolName(part) ?? getToolName(part)
  return PREVIEW_URL_TOOL_NAMES.has(name)
}

export function isAgentFlowPart(part: CherryMessagePart): boolean {
  return isToolUIPart(part) || part.type === 'data-agent-task-event' || hasPartParentToolCallId(part)
}

export function isAgentStatusPart(part: CherryMessagePart): boolean {
  if (part.type === 'data-agent-task-event') return true
  if (!isToolUIPart(part)) return false
  const name = getCanonicalToolName(part) ?? getToolNameFromPart(part)
  return (
    name === AgentToolsType.TaskCreate ||
    name === AgentToolsType.TaskUpdate ||
    name === AgentToolsType.TaskList ||
    name === AgentToolsType.TodoWrite ||
    isReportArtifactsTool(getToolNameFromPart(part))
  )
}

/** Builds newest-first candidates, stopping once an inline or excerpt URL makes older output irrelevant. */
export function findAgentPreviewUrlCandidates(
  messages: CherryUIMessage[],
  partsByMessageId: MessagePartRows
): AgentPreviewUrlCandidate[] {
  const candidates: AgentPreviewUrlCandidate[] = []
  const entries = getOrderedMessageParts(messages, partsByMessageId)

  for (let entryIndex = entries.length - 1; entryIndex >= 0; entryIndex -= 1) {
    const { message, parts } = entries[entryIndex]
    const createdAt = getStableMessageCreatedAt(message)
    for (let partIndex = parts.length - 1; partIndex >= 0; partIndex -= 1) {
      const part = parts[partIndex]
      if (!isToolUIPart(part)) continue
      const toolName = getCanonicalToolName(part) ?? getToolName(part)
      if (!PREVIEW_URL_TOOL_NAMES.has(toolName)) continue

      const output = getToolPartOutput(part)
      if (isDeferredToolOutput(output)) {
        const excerpt = output.excerpt
        const excerptUrl = excerpt ? findAgentPreviewUrlInOutput(`${excerpt.head}\n${excerpt.tail}`) : null
        if (excerptUrl) {
          candidates.push({
            createdAt,
            key: `url:${message.id}\0${partIndex}\0${excerptUrl}`,
            messageId: message.id,
            partIndex,
            type: 'url',
            url: excerptUrl
          })
          return candidates
        }
        const ref = output.$deferredToolResult
        candidates.push({
          createdAt,
          key: `deferred:${message.id}\0${partIndex}\0${ref.topicId}\0${ref.messageId}\0${ref.toolCallId}`,
          messageId: message.id,
          partIndex,
          type: 'deferred',
          ref
        })
        continue
      }

      const url = findAgentPreviewUrlInOutput(output)
      if (!url) continue
      candidates.push({
        createdAt,
        key: `url:${message.id}\0${partIndex}\0${url}`,
        messageId: message.id,
        partIndex,
        type: 'url',
        url
      })
      return candidates
    }
  }

  return candidates
}

/** Captures the current time frontier without materializing deferred outputs. */
export function getAgentPreviewUrlFrontier(
  messages: CherryUIMessage[],
  partsByMessageId: MessagePartRows
): AgentPreviewUrlFrontier | null {
  const entry = getOrderedMessageParts(messages, partsByMessageId).at(-1)
  return entry
    ? {
        createdAt: getStableMessageCreatedAt(entry.message),
        messageId: entry.message.id,
        partsLength: entry.parts.length
      }
    : null
}

/** Returns whether a source was appended after a previously captured time frontier. */
export function isAgentPreviewUrlSourceAfterFrontier(
  source: AgentPreviewUrlSource,
  frontier: AgentPreviewUrlFrontier | null,
  messages: CherryUIMessage[],
  partsByMessageId: MessagePartRows
): boolean {
  if (!frontier) return true
  const entries = getOrderedMessageParts(messages, partsByMessageId)
  const frontierIndex = entries.findIndex(({ message }) => message.id === frontier.messageId)
  const sourceIndex = entries.findIndex(({ message }) => message.id === source.messageId)
  if (sourceIndex < 0) return false
  if (frontierIndex < 0) {
    if (!source.createdAt || !frontier.createdAt) return false
    const sourceTimestamp = Date.parse(source.createdAt)
    const frontierTimestamp = Date.parse(frontier.createdAt)
    if (!Number.isFinite(sourceTimestamp) || !Number.isFinite(frontierTimestamp)) return false
    if (sourceTimestamp !== frontierTimestamp) return sourceTimestamp > frontierTimestamp
    return source.messageId.localeCompare(frontier.messageId) > 0
  }
  if (sourceIndex !== frontierIndex) return sourceIndex > frontierIndex
  return source.partIndex >= frontier.partsLength
}

function isTerminalToolState(state: string | undefined): boolean {
  return state === 'output-available' || state === 'output-error' || state === 'output-denied' || state === 'cancelled'
}

function collectSelectedChildSessionIds(
  selectedToolPart: CherryMessagePart | undefined,
  selectedOutput: unknown,
  messageEntries: Array<{ message: CherryUIMessage; parts: CherryMessagePart[] }>,
  selectedToolCallId: string | undefined
): Set<string> {
  const ids = new Set<string>()
  const addFromSessionItems = (items: unknown) => {
    if (!Array.isArray(items)) return
    for (const item of items) {
      if (isRecord(item) && item.type === 'session' && typeof item.sessionId === 'string' && item.sessionId) {
        ids.add(item.sessionId)
      }
    }
  }
  if (selectedToolPart && isToolUIPart(selectedToolPart)) {
    const canonical = readCherryCallMeta(selectedToolPart)?.canonicalTool
    if (canonical?.kind === 'subagent' && canonical.sessionId) {
      ids.add(canonical.sessionId)
    }
    if (canonical?.kind === 'subagent_control') {
      for (const targetId of canonical.targetIds ?? []) {
        if (targetId) ids.add(targetId)
      }
    }
    const blocks =
      canonical?.kind === 'generic'
        ? canonical.blocks
        : canonical?.kind === 'custom'
          ? canonical.fallback.blocks
          : undefined
    for (const block of blocks ?? []) {
      if (block.type === 'subagent_link' && block.sessionId) {
        ids.add(block.sessionId)
      }
    }
  }
  addFromSessionItems(selectedOutput)
  if (isRecord(selectedOutput)) {
    if (
      isRecord(selectedOutput.details) &&
      typeof selectedOutput.details.sessionId === 'string' &&
      selectedOutput.details.sessionId
    ) {
      ids.add(selectedOutput.details.sessionId)
    }
    if (typeof selectedOutput.subagent_id === 'string' && selectedOutput.subagent_id) {
      ids.add(selectedOutput.subagent_id)
    }
  }
  if (selectedToolCallId) {
    for (const { parts } of messageEntries) {
      for (const part of parts) {
        if (
          part.type === 'data-agent-task-event' &&
          part.data.toolUseId === selectedToolCallId &&
          (part.data.taskType === 'subagent' || part.data.taskType === 'local_agent') &&
          typeof part.data.taskId === 'string' &&
          part.data.taskId
        ) {
          ids.add(part.data.taskId)
        }
      }
    }
  }
  return ids
}

export function buildAgentToolFlowProjection(
  messages: CherryUIMessage[],
  partsByMessageId: MessagePartRows,
  selectedToolCallId?: string,
  selectedToolOutput?: unknown
): AgentToolFlowProjection {
  const toolNodes: AgentToolFlowNode[] = []
  const childrenByParent = new Map<string, string[]>()
  const toolPartByCallId = new Map<string, CherryMessagePart>()
  const messageById = new Map(messages.map((message) => [message.id, message]))
  const messageEntries = getOrderedMessageParts(messages, partsByMessageId)

  for (const { message, parts } of messageEntries) {
    messageById.set(message.id, message)
    parts.forEach((part, partIndex) => {
      if (!isToolUIPart(part)) return
      const toolCallId = getToolCallId(part)
      if (!toolCallId) return

      const parentToolCallId = getPartParentToolCallId(part)
      const canonical = readCherryCallMeta(part)?.canonicalTool
      const input = getToolPartInput(part)
      const canonicalTitle =
        canonical?.kind === 'subagent'
          ? canonical.description?.trim() || canonical.title?.trim()
          : canonical?.kind === 'generic'
            ? canonical.title.trim()
            : canonical?.kind === 'custom'
              ? canonical.fallback.title.trim()
              : canonical?.title?.trim()
      const title =
        canonicalTitle ||
        (isRecord(input)
          ? [input.description, input.subject, input.title, input.name].find(
              (value) => typeof value === 'string' && value.trim()
            )
          : undefined)
      const node: AgentToolFlowNode = {
        ...(typeof title === 'string' && title.trim() ? { title: title.trim() } : {}),
        toolCallId,
        toolName: getCanonicalToolName(part) ?? getToolNameFromPart(part) ?? toolCallId,
        parentToolCallId,
        messageId: message.id,
        partIndex,
        state: getToolPartState(part)
      }
      toolNodes.push(node)
      toolPartByCallId.set(toolCallId, part)
      if (parentToolCallId) {
        const children = childrenByParent.get(parentToolCallId) ?? []
        children.push(toolCallId)
        childrenByParent.set(parentToolCallId, children)
      }
    })
  }

  const selectedToolCallIds = new Set<string>()
  if (selectedToolCallId) {
    selectedToolCallIds.add(selectedToolCallId)
    const stack = [...(childrenByParent.get(selectedToolCallId) ?? [])]
    while (stack.length) {
      const toolCallId = stack.pop()
      if (!toolCallId || selectedToolCallIds.has(toolCallId)) continue
      selectedToolCallIds.add(toolCallId)
      stack.push(...(childrenByParent.get(toolCallId) ?? []))
    }
  }

  const flowMessages: CherryUIMessage[] = []
  const flowPartsByMessageId: Record<string, CherryMessagePart[]> = {}

  if (selectedToolCallIds.size) {
    const selectedTool = toolNodes.find((node) => node.toolCallId === selectedToolCallId)
    const selectedToolPart = selectedToolCallId ? toolPartByCallId.get(selectedToolCallId) : undefined
    const selectedMessage = selectedTool ? messageById.get(selectedTool.messageId) : undefined
    const selectedCreatedAt = getMessageCreatedAt(selectedMessage)
    const promptMessage = createFlowTextMessage(
      `${selectedToolCallId}:agent-flow-prompt`,
      'user',
      getToolPromptText(selectedToolPart),
      selectedCreatedAt
    )
    if (promptMessage) {
      flowMessages.push(promptMessage)
      flowPartsByMessageId[promptMessage.id] = promptMessage.parts
    }

    const selectedOutput =
      selectedToolOutput !== undefined
        ? selectedToolOutput
        : selectedToolPart && 'output' in selectedToolPart
          ? selectedToolPart.output
          : undefined
    const selectedChildSessionIds = collectSelectedChildSessionIds(
      selectedToolPart,
      selectedOutput,
      messageEntries,
      selectedToolCallId
    )

    const taskIds = new Set<string>()
    for (const { parts } of messageEntries) {
      for (const part of parts) {
        if (
          part.type === 'data-agent-task-event' &&
          part.data.toolUseId &&
          part.data.toolUseId !== selectedToolCallId &&
          selectedToolCallIds.has(part.data.toolUseId)
        ) {
          taskIds.add(part.data.taskId)
        }
      }
    }

    const isFlowActive = toolNodes.some(
      (node) => selectedToolCallIds.has(node.toolCallId) && !isTerminalToolState(node.state)
    )
    let pendingAssistantParts: CherryMessagePart[] = []
    let assistantTurnIndex = 0
    let userTurnIndex = 0
    let hasProjectedSessionMessage = false
    let canDedupeInitialPrompt = Boolean(promptMessage)
    const flushAssistantParts = (isFinal = false) => {
      if (!pendingAssistantParts.length && !(isFinal && isFlowActive)) return
      const id =
        assistantTurnIndex === 0
          ? `${selectedToolCallId}:agent-flow-assistant`
          : `${selectedToolCallId}:agent-flow-assistant:${assistantTurnIndex}`
      const partsToFlush = pendingAssistantParts
      pendingAssistantParts = []
      assistantTurnIndex += 1
      const assistantMessage = {
        id,
        role: 'assistant',
        parts: partsToFlush,
        metadata: {
          createdAt: selectedCreatedAt,
          status: isFlowActive ? 'pending' : 'success'
        }
      } as CherryUIMessage
      flowMessages.push(assistantMessage)
      flowPartsByMessageId[assistantMessage.id] = partsToFlush
    }

    for (const { parts } of messageEntries) {
      for (let partIndex = 0; partIndex < parts.length; partIndex++) {
        const part = parts[partIndex]
        if (part.type === 'data-agent-task-event') {
          if (taskIds.has(part.data.taskId)) pendingAssistantParts.push(part)
          continue
        }
        const toolCallId = getToolCallId(part)
        if (toolCallId) {
          if (isToolUIPart(part) && toolCallId !== selectedToolCallId && !selectedToolCallIds.has(toolCallId)) {
            const control = readCherryCallMeta(part)?.canonicalTool
            const controlMessage =
              control?.kind === 'subagent_control' && control.action === 'message' ? control.message?.trim() : undefined
            const targetsSelected =
              control?.kind === 'subagent_control' &&
              (control.targetIds ?? []).some((id) => selectedChildSessionIds.has(id) || selectedToolCallIds.has(id))
            if (controlMessage && targetsSelected) {
              const lastMsg = flowMessages.at(-1)
              const lastText =
                pendingAssistantParts.length === 0 &&
                lastMsg?.role === 'user' &&
                lastMsg.parts.length === 1 &&
                lastMsg.parts[0].type === 'text'
                  ? lastMsg.parts[0].text.trim()
                  : undefined
              if (lastText !== controlMessage) {
                flushAssistantParts(false)
                const id =
                  userTurnIndex === 0 && flowMessages.length === 0
                    ? `${selectedToolCallId}:agent-flow-prompt`
                    : `${selectedToolCallId}:agent-flow-control-user:${toolCallId}`
                userTurnIndex += 1
                const projected: CherryMessagePart[] = [{ type: 'text', text: controlMessage }]
                const userMessage = {
                  id,
                  role: 'user',
                  parts: projected,
                  metadata: { createdAt: selectedCreatedAt }
                } as CherryUIMessage
                flowMessages.push(userMessage)
                flowPartsByMessageId[userMessage.id] = projected
              }
            }
          }
          if (toolCallId === selectedToolCallId || !selectedToolCallIds.has(toolCallId)) continue
        } else {
          const parentToolCallId = getPartParentToolCallId(part)
          if (!parentToolCallId || !selectedToolCallIds.has(parentToolCallId)) continue
        }

        const subagentMessage =
          part.type === 'text' || part.type === 'file' ? readCherryMeta(part)?.subagentMessage : undefined
        if (subagentMessage) {
          const isToSelectedChild = Boolean(
            subagentMessage.recipientSessionId && selectedChildSessionIds.has(subagentMessage.recipientSessionId)
          )
          const isFromSelectedChild = Boolean(
            subagentMessage.senderSessionId && selectedChildSessionIds.has(subagentMessage.senderSessionId)
          )
          const cleanedPart = getPartWithoutParentMetadata(part, true)
          const hasContent =
            cleanedPart.type === 'file' || (cleanedPart.type === 'text' && Boolean(cleanedPart.text.trim()))

          if (isToSelectedChild && !isFromSelectedChild) {
            if (!hasContent) continue
            hasProjectedSessionMessage = true
            const initialPrompt =
              canDedupeInitialPrompt &&
              pendingAssistantParts.length === 0 &&
              flowMessages.length === 1 &&
              flowMessages[0].role === 'user'
                ? flowMessages[0]
                : undefined
            const initialPromptText =
              initialPrompt?.parts.length === 1 && initialPrompt.parts[0].type === 'text'
                ? initialPrompt.parts[0].text.trim()
                : undefined
            const projectedText = cleanedPart.type === 'text' ? cleanedPart.text.trim() : undefined
            canDedupeInitialPrompt = false
            if (initialPromptText && projectedText === initialPromptText) continue

            flushAssistantParts(false)
            const id =
              userTurnIndex === 0 && flowMessages.length === 0
                ? `${selectedToolCallId}:agent-flow-prompt`
                : `${selectedToolCallId}:agent-flow-user:${userTurnIndex}`
            userTurnIndex += 1
            const projected = [cleanedPart]
            const userMessage = {
              id,
              role: 'user',
              parts: projected,
              metadata: { createdAt: selectedCreatedAt }
            } as CherryUIMessage
            flowMessages.push(userMessage)
            flowPartsByMessageId[userMessage.id] = projected
            continue
          }

          if (isFromSelectedChild && !isToSelectedChild) {
            if (!hasContent) continue
            hasProjectedSessionMessage = true
            pendingAssistantParts.push(cleanedPart)
            continue
          }
        }

        pendingAssistantParts.push(getPartWithoutParentMetadata(part))
      }
    }

    const selectedOutputText = textFromContent(selectedOutput)
    const details = isRecord(selectedOutput) ? selectedOutput.details : undefined
    const isPiSubagentReceipt =
      selectedToolPart &&
      isToolUIPart(selectedToolPart) &&
      (getToolName(selectedToolPart) === 'subagent' || getToolName(selectedToolPart) === 'subagent_fork') &&
      isRecord(details) &&
      typeof details.sessionId === 'string' &&
      typeof details.background === 'boolean'
    const hasChildPartContent = (parts: CherryMessagePart[]) =>
      parts.some((part) => (part.type === 'text' && Boolean(part.text.trim())) || part.type === 'file')
    const hasChildContent =
      hasProjectedSessionMessage ||
      hasChildPartContent(pendingAssistantParts) ||
      flowMessages.some((flowMessage) => flowMessage.role === 'assistant' && hasChildPartContent(flowMessage.parts))
    const selectedCanonical =
      selectedToolPart && isToolUIPart(selectedToolPart)
        ? readCherryCallMeta(selectedToolPart)?.canonicalTool
        : undefined
    const isSubagentTool = isSubagentCanonicalTool(selectedCanonical)
    // A detached Agent result is only a control receipt and may expose internal ids or paths. Its
    // actual conversation already arrives through the child flow parts collected above.
    const outputText =
      isBackgroundAgentLaunchReceipt(selectedOutput, selectedOutputText) ||
      (isPiSubagentReceipt && (details.background || hasChildContent)) ||
      (isSubagentTool && hasChildContent)
        ? undefined
        : selectedOutputText
    if (outputText) pendingAssistantParts.push({ type: 'text', text: outputText })
    flushAssistantParts(true)
  }

  return {
    selectedTool: selectedToolCallId ? toolNodes.find((node) => node.toolCallId === selectedToolCallId) : undefined,
    toolNodes,
    selectedToolCallIds,
    messages: flowMessages,
    partsByMessageId: flowPartsByMessageId
  }
}

interface TaskPlanProjectionState {
  tasks: Map<string, AgentStatusTask>
  /** Undefined until a TaskCreate is observed, preserving TaskList-only history. */
  currentPlanTaskIds?: Set<string>
  planMessageId?: string
  listSnapshotMessageId?: string
}

function applyTaskToolPart(
  state: TaskPlanProjectionState,
  part: CherryMessagePart,
  fallbackId: string,
  toolName: string | undefined,
  messageId: string
): boolean {
  const taskMap = state.tasks
  const input = getToolPartInput(part)
  const output = getToolPartOutput(part)

  if (toolName === AgentToolsType.TaskCreate) {
    const currentPlanCompleted =
      taskMap.size > 0 && Array.from(taskMap.values()).every((task) => task.status === 'completed')
    const currentPlanFromEarlierMessage =
      state.currentPlanTaskIds !== undefined && state.planMessageId !== undefined && state.planMessageId !== messageId
    const listOnlyFromEarlierMessage =
      state.currentPlanTaskIds === undefined &&
      taskMap.size > 0 &&
      state.listSnapshotMessageId !== undefined &&
      state.listSnapshotMessageId !== messageId
    if (currentPlanCompleted || currentPlanFromEarlierMessage || listOnlyFromEarlierMessage) {
      taskMap.clear()
      state.currentPlanTaskIds = new Set()
      state.planMessageId = messageId
      state.listSnapshotMessageId = undefined
    } else if (taskMap.size === 0 && !state.currentPlanTaskIds) {
      state.currentPlanTaskIds = new Set()
      state.planMessageId = messageId
    }

    const inputRecord = isTaskRecord(input) ? input : {}
    const outputRecord = isTaskRecord(output) ? output : {}
    const outputTask = isTaskRecord(outputRecord.task) ? outputRecord.task : undefined
    const outputTextId =
      typeof output === 'string' ? output.match(/^Task #(\S+) created successfully:/)?.[1] : undefined
    const id =
      (outputTask ? getTaskId(outputTask) : undefined) ?? outputTextId ?? getNextTaskOrdinalId(taskMap) ?? fallbackId
    const title = (outputTask ? getTaskTitle(outputTask) : undefined) ?? getTaskTitle(inputRecord, id) ?? id
    const activeText = getTaskActiveText(inputRecord)
    taskMap.set(id, { id, title, activeText, status: 'pending' })
    state.currentPlanTaskIds?.add(id)
    return true
  }

  if (toolName === AgentToolsType.TaskUpdate) {
    const inputRecord = isTaskRecord(input) ? input : {}
    const id = getTaskId(inputRecord) ?? (isTaskRecord(output) ? getTaskId(output) : undefined) ?? fallbackId
    const taskStatus = inputRecord.status ?? (isTaskRecord(output) ? output.status : undefined)
    if (isDeletedTaskStatus(taskStatus)) {
      if (getToolPartState(part) !== 'output-available') return true
      const deleted = (isRecord(output) && output.success === true) || output === `Updated task #${id} deleted`
      if (!deleted) return true
      taskMap.delete(id)
      state.currentPlanTaskIds?.delete(id)
      return true
    }
    const existing = taskMap.get(id)
    const status = normalizeTaskStatus(inputRecord.status)
    taskMap.set(id, {
      id,
      title: getTaskTitle(inputRecord, existing?.title ?? id) ?? existing?.title ?? id,
      activeText: getTaskActiveText(inputRecord) ?? existing?.activeText,
      status: status ?? existing?.status ?? 'pending'
    })
    return true
  }

  if (toolName === AgentToolsType.TaskList) {
    const partState = getToolPartState(part)
    if (partState !== 'output-available') return false

    let rows: unknown[]
    if (isTaskRecord(output) && Array.isArray(output.tasks)) {
      rows = output.tasks
    } else if (typeof output === 'string' && /^no tasks found\b/i.test(output.trim())) {
      rows = []
    } else {
      return false
    }

    if (state.currentPlanTaskIds === undefined && state.listSnapshotMessageId === undefined) {
      state.listSnapshotMessageId = messageId
    }
    const snapshotTaskIds = new Set<string>()
    for (const task of rows) {
      if (!isTaskRecord(task)) continue
      const id = getTaskId(task)
      if (!id) continue
      snapshotTaskIds.add(id)
      if (isDeletedTaskStatus(task.status)) {
        taskMap.delete(id)
        state.currentPlanTaskIds?.delete(id)
        continue
      }
      const title = getTaskTitle(task, id)
      if (!title) continue
      if (state.currentPlanTaskIds && !state.currentPlanTaskIds.has(id)) continue
      taskMap.set(id, {
        id,
        title,
        status: normalizeTaskStatus(task.status) ?? 'pending'
      })
    }
    for (const id of taskMap.keys()) {
      if (!snapshotTaskIds.has(id)) {
        taskMap.delete(id)
        state.currentPlanTaskIds?.delete(id)
      }
    }
    return true
  }

  return false
}

function getNextTaskOrdinalId(taskMap: Map<string, AgentStatusTask>): string | undefined {
  for (let index = 1; index <= taskMap.size + 1; index += 1) {
    const id = String(index)
    if (!taskMap.has(id)) return id
  }
  return undefined
}

// Keyed on the canonical TodoWrite identity: every runtime's native todo tool normalizes onto
// it through the transport-tagged tool-name mapping, so no runtime is special-cased here.
function getTodoSnapshot(part: CherryMessagePart): AgentStatusTask[] | undefined {
  if (getCanonicalToolName(part) !== AgentToolsType.TodoWrite || getToolPartState(part) !== 'output-available') {
    return undefined
  }

  const input = getToolPartInput(part)
  if (!isRecord(input) || !Array.isArray(input.todos)) return undefined

  return input.todos.flatMap((todo, index) => {
    if (!isRecord(todo) || typeof todo.content !== 'string') return []
    const title = todo.content.trim()
    if (!title) return []

    return [
      {
        id: `todo:${index}:${title}`,
        title,
        status: (typeof todo.status === 'string' ? normalizeTaskStatus(todo.status) : undefined) ?? 'pending'
      }
    ]
  })
}

const RUN_TASK_TERMINAL_STATUSES = new Set<AgentRunTask['status']>(['completed', 'stopped', 'error'])

function isPlaceholderTaskTitle(title: string | undefined, taskId: string): boolean {
  const trimmed = title?.trim()
  return !trimmed || trimmed === taskId || trimmed.toLowerCase() === 'subagent'
}

function applyAgentTaskEvent(
  runTaskMap: Map<string, AgentRunTask>,
  data: AgentTaskEventPartData,
  originMessageId?: string,
  originMessageIds?: Map<string, string>
): void {
  const existing = runTaskMap.get(data.taskId)
  // A completion's summary is prose, not a name — it must never become the row title.
  const incomingTitle = data.title?.trim() || data.description?.trim()
  const title =
    existing && !isPlaceholderTaskTitle(existing.title, data.taskId)
      ? existing.title
      : incomingTitle || existing?.title || data.taskId

  // Events reach this map from two orderings (message parts, then the late-event cache), so a stale
  // pre-completion event can apply after the completion did. A settled task never resurrects.
  const incoming = data.status ?? existing?.status ?? 'pending'
  const status =
    existing && RUN_TASK_TERMINAL_STATUSES.has(existing.status) && !RUN_TASK_TERMINAL_STATUSES.has(incoming)
      ? existing.status
      : incoming
  const activeText = data.activeText ?? data.description ?? existing?.activeText

  runTaskMap.set(data.taskId, {
    id: data.taskId,
    toolUseId: data.toolUseId ?? existing?.toolUseId,
    title,
    activeText,
    status,
    taskType: data.taskType ?? existing?.taskType,
    subagentType: data.subagentType ?? existing?.subagentType,
    workflowName: data.workflowName ?? existing?.workflowName,
    summary: data.summary ?? existing?.summary,
    lastToolName: data.lastToolName ?? existing?.lastToolName,
    outputFile: data.outputFile ?? existing?.outputFile,
    canStop: data.canStop ?? existing?.canStop,
    usage: data.usage ?? existing?.usage
  })
  if (originMessageId && !originMessageIds?.has(data.taskId)) {
    originMessageIds?.set(data.taskId, originMessageId)
  }
}

function isReportArtifactsTool(toolName: string | undefined): boolean {
  return toolName === REPORT_ARTIFACTS_TOOL_NAME || (toolName?.endsWith(`__${REPORT_ARTIFACTS_TOOL_NAME}`) ?? false)
}

function getPathBasename(path: string): string {
  const segments = path
    .trim()
    .split(/[/\\]+/)
    .filter(Boolean)
  return segments.at(-1) ?? path
}

export function buildAgentRightPaneStatus(
  messages: CherryUIMessage[],
  partsByMessageId: MessagePartRows,
  /**
   * Latest per-task lifecycle edge for the current CLI process. Applied last by task id so a
   * background task's completion settles the row the transcript parts built.
   */
  lateTaskEvents: AgentSessionTaskEvents = {},
  /** Omitted means "trust the events" — production always passes it. */
  liveness?: AgentRunLiveness
): AgentRightPaneStatus {
  const taskPlanState: TaskPlanProjectionState = { tasks: new Map() }
  const taskMap = taskPlanState.tasks
  let todoSnapshotTasks: AgentStatusTask[] | undefined
  let taskPlanMessageId: string | undefined
  const runTaskMap = new Map<string, AgentRunTask>()
  const runTaskOriginMessageIds = new Map<string, string>()
  const artifactByPath = new Map<string, AgentArtifactFile>()

  for (const message of messages) {
    const parts = messagePartsAt(partsByMessageId, message.id) ?? message.parts ?? []
    parts.forEach((part, partIndex) => {
      if (isDataUIPart(part) && part.type === 'data-agent-task-event') {
        applyAgentTaskEvent(runTaskMap, part.data, message.id, runTaskOriginMessageIds)
      }

      if (!isToolUIPart(part)) return
      const toolName = getToolNameFromPart(part)
      const fallbackId = getToolCallId(part) ?? `${message.id}-${partIndex}`
      // The plan has two writers — the incremental task ledger and full-list todo snapshots —
      // and the most recent writer owns it: a later ledger write invalidates an earlier snapshot.
      // Both writers are main-agent-only: spawned-run parts are parented under their Task call.
      if (!hasPartParentToolCallId(part)) {
        if (applyTaskToolPart(taskPlanState, part, fallbackId, getCanonicalToolName(part) ?? toolName, message.id)) {
          todoSnapshotTasks = undefined
          taskPlanMessageId = message.id
        }
        const todoSnapshot = getTodoSnapshot(part)
        if (todoSnapshot !== undefined) {
          todoSnapshotTasks = todoSnapshot
          taskPlanMessageId = message.id
        }
      }

      if (isReportArtifactsTool(toolName)) {
        const parsed = reportArtifactsInputSchema.safeParse(getToolPartInput(part))
        if (parsed.success) {
          for (const artifact of parsed.data.artifacts) {
            const path = artifact.path.trim()
            if (!path) continue
            artifactByPath.set(path, {
              toolCallId: fallbackId,
              path,
              name: getPathBasename(path),
              description: artifact.description
            })
          }
        }
      }
    })
  }

  for (const data of Object.values(lateTaskEvents)) {
    applyAgentTaskEvent(runTaskMap, data)
  }

  // A run only settles if its completion event arrives; an interrupted turn, a crashed CLI or an
  // app restart means it never will. Foreground liveness belongs to the originating assistant row,
  // while background liveness comes only from the runtime's current background-task membership snapshot.
  if (liveness) {
    for (const [id, task] of runTaskMap) {
      if (RUN_TASK_TERMINAL_STATUSES.has(task.status)) continue
      const originMessageId = runTaskOriginMessageIds.get(id)
      if (
        (originMessageId && liveness.activeMessageIds.has(originMessageId)) ||
        liveness.liveBackgroundTaskIds.has(id)
      ) {
        continue
      }
      runTaskMap.set(id, { ...task, status: 'pending', activeText: undefined })
    }
  }

  // The SDK's task tools share one id space with spawned runs, so `TaskList` output can echo a
  // running subagent back into the plan. The runs section owns those ids; keep the plan to items
  // that are only ever plan.
  for (const id of runTaskMap.keys()) {
    taskMap.delete(id)
  }

  const isTaskPlanActive =
    taskPlanMessageId !== undefined && (!liveness || liveness.activeMessageIds.has(taskPlanMessageId))
  const tasks = (todoSnapshotTasks ?? Array.from(taskMap.values())).map(
    (task): AgentStatusTask =>
      !isTaskPlanActive && task.status === 'in_progress' ? { ...task, status: 'pending', activeText: undefined } : task
  )
  const completedTaskCount = tasks.filter((task) => task.status === 'completed').length

  return {
    tasks,
    completedTaskCount,
    totalTaskCount: tasks.length,
    isTaskPlanActive,
    runTasks: Array.from(runTaskMap.values()),
    artifacts: Array.from(artifactByPath.values())
  }
}
