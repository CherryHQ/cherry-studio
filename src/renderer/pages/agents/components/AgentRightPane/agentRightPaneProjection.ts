import { getToolName, isDataUIPart, isToolUIPart } from 'ai'

import { extractSubagentAvatarIdentity } from '@renderer/components/Avatar/SubagentAvatar'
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
import {
  collectSubagentIdentifiersFromPart,
  getCanonicalToolName,
  isSubagentCanonicalTool
} from '@renderer/components/chat/messages/tools/toolResponse'
import {
  type MessagePartRows,
  messagePartEntries,
  messagePartsAt,
  PartOverrides
} from '@renderer/utils/message/messagePartRows'
import {
  type AgentSessionTaskEvents,
  type AgentTaskFlowKind,
  resolveAgentTaskFlowKind
} from '@shared/ai/agentSessionBackgroundTasks'
import { REPORT_ARTIFACTS_TOOL_NAME, reportArtifactsInputSchema } from '@shared/ai/builtinTools'
import { LocalAgentPlanSchema } from '@shared/ai/localAgent'
import { type DeferredToolResultRef, isDeferredToolOutput } from '@shared/ai/transport'
import type { CherryMessagePart, CherryUIMessage } from '@shared/data/types/message'
import { type AgentTaskEventPartData, readCherryCallMeta, readCherryMeta } from '@shared/data/types/uiParts'

export { type AgentTaskFlowKind, resolveAgentTaskFlowKind }

export interface AgentToolFlowOpenInput {
  toolCallId: string
  taskId?: string
  toolName?: string
  title?: string
  agentId?: string
  role?: string
  flowKind?: AgentTaskFlowKind
}

export interface AgentToolFlowTarget {
  readonly toolCallId: string
  readonly taskId?: string
  readonly title?: string
  readonly agentId?: string
  readonly role?: string
}

export interface AgentToolFlowSourceMeta {
  agentId?: string
  role?: string
  isShell?: boolean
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

export type AgentShellOutputSource =
  | { readonly type: 'inline-stream'; readonly text: string; readonly truncated?: boolean }
  | { readonly type: 'deferred-result'; readonly ref: DeferredToolResultRef }
  | { readonly type: 'none' }

export interface AgentShellFlowProjection {
  readonly command?: string
  readonly cwd?: string
  readonly description?: string
  readonly outputSource: AgentShellOutputSource
  readonly errorText?: string
  readonly status: AgentRunTask['status']
  readonly exitCode?: number
  readonly signal?: string
  readonly truncated?: boolean
  readonly summary?: string
  readonly durationMs?: number
}

interface AgentTaskInspectorBase {
  readonly toolCallId: string
  readonly title: string
  readonly taskId?: string
  readonly canStop?: boolean
}

export type AgentShellTaskInspectorModel = AgentTaskInspectorBase &
  AgentShellFlowProjection & {
    readonly kind: 'shell'
  }

export type AgentWorkflowTaskInspectorModel = AgentTaskInspectorBase & {
  readonly kind: 'workflow'
  readonly status: AgentRunTask['status']
  readonly workflowName?: string
  readonly activeText?: string
  readonly summary?: string
}

export type AgentSubagentTaskInspectorModel = AgentTaskInspectorBase & {
  readonly kind: 'subagent'
  readonly status?: AgentRunTask['status']
  readonly agentId?: string
  readonly role?: string
}

/**
 * Discriminated inspector model shared by workbench tab chrome and the right-pane body so
 * non-conversation tasks (shell, workflow) never fall through into the subagent MessageList.
 */
export type AgentTaskInspectorModel =
  | AgentSubagentTaskInspectorModel
  | AgentShellTaskInspectorModel
  | AgentWorkflowTaskInspectorModel

/**
 * An item on the main agent's own plan, projected onto `data-agent-plan` entries by
 * the main-process runtime/session layer (covering Codex, ACP, TodoWrite, and task-ledger tools).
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

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function nonBlankText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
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

function getSubagentResumeId(part: CherryMessagePart): string | undefined {
  const input = getToolPartInput(part)
  return isRecord(input) ? nonEmptyString(input.resume) : undefined
}

function getSpawnToolTitle(part: CherryMessagePart): string | undefined {
  const canonical = readCherryCallMeta(part as { callProviderMetadata?: unknown })?.canonicalTool
  if (canonical?.kind === 'subagent') {
    const title = nonEmptyString(canonical.description) ?? nonEmptyString(canonical.title)
    if (title) return title
  }
  const input = getToolPartInput(part)
  return isRecord(input) ? (nonEmptyString(input.description) ?? nonEmptyString(input.title)) : undefined
}

/**
 * Resolves a subagent continuation call (or a known task id) back to the original spawning tool call
 * used by child archive projections, preserving the stable flow identity across resumed runs.
 */
export function resolveAgentToolFlowAnchor(
  messages: CherryUIMessage[],
  partsByMessageId: MessagePartRows,
  input: Pick<AgentToolFlowOpenInput, 'toolCallId' | 'taskId'>
): AgentToolFlowTarget {
  const entries = getOrderedMessageParts(messages, partsByMessageId)
  const continuationCalls = new Set<string>()
  const anchorByTarget = new Map<string, string>()
  const spawnMetaByCallId = new Map<string, { title?: string; agentId?: string; role?: string }>()

  for (const { parts } of entries) {
    for (const part of parts) {
      if (!isToolUIPart(part)) continue
      const partToolCallId = getToolCallId(part)
      if (!partToolCallId) continue
      const canonical = readCherryCallMeta(part)?.canonicalTool
      if (canonical?.kind === 'subagent_control' || getSubagentResumeId(part)) {
        continuationCalls.add(partToolCallId)
        continue
      }
      const identifiers = collectSubagentIdentifiersFromPart(part)
      if (!identifiers.length) continue
      for (const id of identifiers) {
        if (id !== partToolCallId && !anchorByTarget.has(id)) anchorByTarget.set(id, partToolCallId)
      }
      const identity = extractSubagentAvatarIdentity(getToolPartInput(part), canonical)
      const title = getSpawnToolTitle(part)
      spawnMetaByCallId.set(partToolCallId, {
        ...(title && { title }),
        ...(identity.agentId && { agentId: identity.agentId }),
        ...(identity.role && { role: identity.role })
      })
    }
  }

  const anchorByTaskId = new Map<string, string>()
  const taskByTrigger = new Map<string, string>()
  const taskMetaByTaskId = new Map<string, { title?: string; subagent: boolean; role?: string }>()
  for (const { parts } of entries) {
    for (const part of parts) {
      if (part.type !== 'data-agent-task-event') continue
      const { taskId, toolUseId, taskType, subagentType, title, description } = part.data
      if (!taskId) continue
      const meta = taskMetaByTaskId.get(taskId) ?? { subagent: false }
      if (taskType === 'subagent' || taskType === 'local_agent' || subagentType) meta.subagent = true
      if (subagentType && !meta.role) meta.role = subagentType
      const eventTitle = nonEmptyString(title) ?? nonEmptyString(description)
      if (eventTitle && !meta.title && !isPlaceholderTaskTitle(eventTitle, taskId)) meta.title = eventTitle
      taskMetaByTaskId.set(taskId, meta)
      if (!toolUseId) continue
      if (!continuationCalls.has(toolUseId) && !anchorByTaskId.has(taskId)) anchorByTaskId.set(taskId, toolUseId)
      if (!taskByTrigger.has(toolUseId)) taskByTrigger.set(toolUseId, taskId)
    }
  }

  const taskId = input.taskId ?? taskByTrigger.get(input.toolCallId)
  const anchor =
    (taskId ? (anchorByTaskId.get(taskId) ?? anchorByTarget.get(taskId)) : undefined) ??
    (spawnMetaByCallId.has(input.toolCallId) ? input.toolCallId : undefined)
  const toolCallId = anchor ?? input.toolCallId
  const taskMeta = taskId ? taskMetaByTaskId.get(taskId) : undefined
  const spawnMeta = spawnMetaByCallId.get(toolCallId) ?? spawnMetaByCallId.get(input.toolCallId)
  const role = spawnMeta?.role ?? taskMeta?.role
  const title =
    (taskMeta?.subagent ? (taskMeta.title ?? spawnMeta?.title) : undefined) ?? (spawnMeta ? spawnMeta.title : undefined)
  return {
    toolCallId,
    ...(taskId && { taskId }),
    ...(title && { title }),
    ...(spawnMeta?.agentId && { agentId: spawnMeta.agentId }),
    ...(role && { role })
  }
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
  if (part.type === 'data-agent-task-event' || part.type === 'data-agent-plan') return true
  if (!isToolUIPart(part)) return false
  return isReportArtifactsTool(getToolNameFromPart(part))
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

function isShellFlowToolPart(part: CherryMessagePart): boolean {
  if (!isToolUIPart(part)) return false
  const canonical = readCherryCallMeta(part)?.canonicalTool
  if (canonical) return canonical.kind === 'shell'
  const toolName = (getCanonicalToolName(part) ?? getToolNameFromPart(part) ?? '').toLowerCase()
  return toolName === 'bash' || toolName === 'bashoutput' || toolName === 'powershell' || toolName === 'run_command'
}

function extractFlowMetaFromParts(
  parts: readonly CherryMessagePart[],
  toolCallId: string
): AgentToolFlowSourceMeta | null {
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const part = parts[i]
    if (typeof part !== 'object' || part === null) continue
    const partType = part.type
    if (partType !== 'dynamic-tool' && !partType.startsWith('tool-')) continue
    if (getToolCallId(part) !== toolCallId || !isToolUIPart(part)) continue
    const canonical = readCherryCallMeta(part)?.canonicalTool
    const identity = extractSubagentAvatarIdentity(getToolPartInput(part), canonical)
    const isShell = isShellFlowToolPart(part)
    return {
      ...identity,
      ...(isShell ? { isShell: true } : {})
    }
  }
  return null
}

/** Reverse-scans live overrides then history so click-time lookup hits recent turns without copying rows. */
export function findAgentToolFlowMeta(
  messages: CherryUIMessage[],
  partsByMessageId: MessagePartRows,
  toolCallId: string
): AgentToolFlowSourceMeta {
  const live = partsByMessageId instanceof PartOverrides ? partsByMessageId.replacements : undefined
  if (live) {
    for (const parts of live.values()) {
      const hit = extractFlowMetaFromParts(parts, toolCallId)
      if (hit) return hit
    }
  }

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (live?.has(message.id)) continue
    const parts = messagePartsAt(partsByMessageId, message.id) ?? message.parts ?? []
    const hit = extractFlowMetaFromParts(parts, toolCallId)
    if (hit) return hit
  }

  if (!live) {
    const seen = new Set(messages.map((message) => message.id))
    for (const [id, parts] of messagePartEntries(partsByMessageId)) {
      if (seen.has(id)) continue
      const hit = extractFlowMetaFromParts(parts, toolCallId)
      if (hit) return hit
    }
  }

  return {}
}

function extractShellOutputText(value: unknown): string | undefined {
  if (typeof value === 'string') return nonBlankText(value)
  if (Array.isArray(value)) {
    const joined = value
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
      .filter((item): item is string => Boolean(item))
      .join('\n')
    return nonBlankText(joined)
  }
  if (!isRecord(value)) return undefined
  if ('stdout' in value || 'stderr' in value) {
    const parts = [value.isImage ? undefined : nonBlankText(value.stdout), nonBlankText(value.stderr)].filter(
      (item): item is string => Boolean(item)
    )
    return parts.length ? parts.join('\n') : undefined
  }
  // A background launch receipt with no stdout/stderr carries control metadata, not terminal output.
  if ('backgroundTaskId' in value) {
    return extractShellOutputText(value.output) ?? extractShellOutputText(value.content)
  }
  if ('terminalId' in value && Object.keys(value).every((key) => key === 'type' || key === 'terminalId')) {
    return undefined
  }
  for (const key of ['output', 'content', 'result', 'text']) {
    const text = extractShellOutputText(value[key])
    if (text) return text
  }
  return textFromContent(value)
}

function findSelectedToolPart(
  messages: CherryUIMessage[],
  partsByMessageId: MessagePartRows,
  selectedToolCallId: string | undefined
): CherryMessagePart | undefined {
  if (!selectedToolCallId) return undefined
  let matched: CherryMessagePart | undefined
  for (const { parts } of getOrderedMessageParts(messages, partsByMessageId)) {
    for (const part of parts) {
      if (isToolUIPart(part) && getToolCallId(part) === selectedToolCallId) {
        matched = part
      }
    }
  }
  return matched
}

function deriveShellFlowStatus(
  part: CherryMessagePart | undefined,
  task: AgentRunTask | undefined,
  exitCode: number | undefined
): AgentRunTask['status'] {
  if (task?.status && task.status !== 'pending') return task.status
  const state = part ? getToolPartState(part) : undefined
  if (state === 'output-error') return 'error'
  if (state === 'output-denied' || state === 'cancelled') return 'stopped'
  if (state === 'output-available') return exitCode !== undefined && exitCode !== 0 ? 'error' : 'completed'
  if (state === 'input-streaming' || state === 'input-available') return 'in_progress'
  return task?.status ?? 'pending'
}

function resolveShellOutputSource(
  terminal: { output?: string; truncated?: boolean } | undefined,
  partOutput: unknown,
  selectedToolOutput: unknown,
  canonicalOutput: unknown
): AgentShellOutputSource {
  const terminalText = nonBlankText(terminal?.output)
  if (terminalText) {
    return {
      type: 'inline-stream',
      text: terminalText,
      ...(terminal?.truncated !== undefined && { truncated: terminal.truncated })
    }
  }
  if (selectedToolOutput !== undefined) {
    const resolvedText = extractShellOutputText(selectedToolOutput)
    if (resolvedText) {
      return {
        type: 'inline-stream',
        text: resolvedText,
        ...(terminal?.truncated !== undefined && { truncated: terminal.truncated })
      }
    }
    return { type: 'none' }
  }
  if (isDeferredToolOutput(partOutput)) {
    return { type: 'deferred-result', ref: partOutput.$deferredToolResult }
  }
  const inlineText = extractShellOutputText(partOutput !== undefined ? partOutput : canonicalOutput)
  if (inlineText) {
    return {
      type: 'inline-stream',
      text: inlineText,
      ...(terminal?.truncated !== undefined && { truncated: terminal.truncated })
    }
  }
  return { type: 'none' }
}

export function buildAgentShellFlowProjection(
  messages: CherryUIMessage[],
  partsByMessageId: MessagePartRows,
  selectedToolCallId?: string,
  selectedToolOutput?: unknown,
  task?: AgentRunTask,
  fallbackTitle?: string
): AgentShellFlowProjection {
  const part = findSelectedToolPart(messages, partsByMessageId, selectedToolCallId)
  const canonical = part && isToolUIPart(part) ? readCherryCallMeta(part)?.canonicalTool : undefined
  const shellCanonical = canonical?.kind === 'shell' ? canonical : undefined
  const input = part ? getToolPartInput(part) : undefined
  const command =
    nonEmptyString(shellCanonical?.command) ??
    (isRecord(input) ? (nonEmptyString(input.command) ?? nonEmptyString(input.CommandLine)) : undefined) ??
    nonEmptyString(task?.title) ??
    nonEmptyString(fallbackTitle)
  const cwd =
    nonEmptyString(shellCanonical?.cwd) ??
    (isRecord(input) ? (nonEmptyString(input.cwd) ?? nonEmptyString(input.Cwd)) : undefined)
  const rawDescription =
    nonEmptyString(shellCanonical?.description) ?? (isRecord(input) ? nonEmptyString(input.description) : undefined)
  const description = rawDescription && rawDescription !== command ? rawDescription : undefined
  const terminal = shellCanonical?.terminal
  const partOutput = part && 'output' in part ? part.output : undefined
  const rawOutput = selectedToolOutput !== undefined ? selectedToolOutput : partOutput
  const outputSource = resolveShellOutputSource(terminal, partOutput, selectedToolOutput, shellCanonical?.output)
  const errorText = part && 'errorText' in part ? nonEmptyString(part.errorText) : undefined
  const exitCode =
    terminal?.exitCode ??
    (isRecord(rawOutput) && typeof rawOutput.exitCode === 'number' ? rawOutput.exitCode : undefined)
  const status = deriveShellFlowStatus(part, task, exitCode)
  const rawSummary = nonEmptyString(task?.summary)
  const summary = rawSummary && rawSummary !== command && rawSummary !== description ? rawSummary : undefined

  return {
    ...(command && { command }),
    ...(cwd && { cwd }),
    ...(description && { description }),
    outputSource,
    ...(errorText && { errorText }),
    status,
    ...(exitCode !== undefined && { exitCode }),
    ...(terminal?.signal && { signal: terminal.signal }),
    ...(terminal?.truncated !== undefined && { truncated: terminal.truncated }),
    ...(summary && { summary }),
    ...(task?.usage?.durationMs !== undefined && { durationMs: task.usage.durationMs })
  }
}

export function buildAgentTaskInspectorModel({
  tab,
  messages,
  partsByMessageId,
  selectedToolOutput,
  task,
  liveBackgroundTaskId
}: {
  tab: {
    readonly toolCallId: string
    readonly title: string
    readonly flowKind: AgentTaskFlowKind
    readonly status?: AgentRunTask['status']
    readonly agentId?: string
    readonly role?: string
  }
  messages: CherryUIMessage[]
  partsByMessageId: MessagePartRows
  selectedToolOutput?: unknown
  task?: AgentRunTask
  liveBackgroundTaskId?: string
}): AgentTaskInspectorModel {
  const base: AgentTaskInspectorBase = {
    toolCallId: tab.toolCallId,
    title: tab.title,
    ...(task?.id || liveBackgroundTaskId ? { taskId: task?.id ?? liveBackgroundTaskId } : {}),
    ...(task?.canStop !== undefined ? { canStop: task.canStop } : {})
  }

  switch (tab.flowKind) {
    case 'shell':
      return {
        ...base,
        kind: 'shell',
        ...buildAgentShellFlowProjection(
          messages,
          partsByMessageId,
          tab.toolCallId,
          selectedToolOutput,
          task,
          tab.title
        )
      }
    case 'workflow':
      return {
        ...base,
        kind: 'workflow',
        status: task?.status ?? tab.status ?? (liveBackgroundTaskId ? 'in_progress' : 'pending'),
        ...(task?.workflowName && { workflowName: task.workflowName }),
        ...(task?.activeText && { activeText: task.activeText }),
        ...(task?.summary && { summary: task.summary })
      }
    case 'subagent':
      return {
        ...base,
        kind: 'subagent',
        ...(tab.status && { status: tab.status }),
        ...(tab.agentId && { agentId: tab.agentId }),
        ...(tab.role && { role: tab.role })
      }
  }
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

type AgentPlanUpdate =
  | { kind: 'entries'; planId?: string; tasks: AgentStatusTask[] }
  | { kind: 'removed'; planId?: string }

function getAgentPlanUpdate(part: CherryMessagePart): AgentPlanUpdate | undefined {
  if (part.type !== 'data-agent-plan') return undefined
  const parsed = LocalAgentPlanSchema.safeParse(part.data)
  if (!parsed.success) return undefined

  const planId = 'id' in part && typeof part.id === 'string' ? part.id : undefined
  if (parsed.data.removed === true) {
    return { kind: 'removed', planId }
  }
  if (!Array.isArray(parsed.data.entries)) return undefined

  const tasks: AgentStatusTask[] = parsed.data.entries.flatMap((entry, index) => {
    const title = entry.content.trim()
    if (!title) return []
    const activeText = entry.activeForm?.trim() || undefined
    return [
      {
        id: entry.id ?? `plan:${planId ?? 'default'}:${index}:${title}`,
        title,
        status: entry.status,
        ...(activeText ? { activeText } : {})
      }
    ]
  })
  return { kind: 'entries', planId, tasks }
}

const RUN_TASK_TERMINAL_STATUSES = new Set<AgentRunTask['status']>(['completed', 'stopped', 'error'])

function isPlaceholderTaskTitle(title: string | undefined, taskId: string): boolean {
  const trimmed = title?.trim()
  return !trimmed || trimmed === taskId || trimmed.toLowerCase() === 'subagent'
}

interface AgentTaskRunState {
  runId?: string
  triggerToolUseId?: string
}

function applyAgentTaskEvent(
  runTaskMap: Map<string, AgentRunTask>,
  data: AgentTaskEventPartData,
  originMessageId?: string,
  originMessageIds?: Map<string, string>,
  runStates: Map<string, AgentTaskRunState> = new Map()
): void {
  const state = runStates.get(data.taskId)
  // Run ids sort by plain string comparison in open order; a frame naming an older run is late.
  if (data.runId && state?.runId && data.runId < state.runId) return
  const existing = runTaskMap.get(data.taskId)
  const runChanged = Boolean(data.runId && data.runId !== state?.runId)
  const triggerChanged = Boolean(
    data.toolUseId && data.toolUseId !== existing?.toolUseId && data.toolUseId !== state?.triggerToolUseId
  )
  // A completion's summary is prose, not a name — it must never become the row title.
  const incomingTitle = data.title?.trim() || data.description?.trim()
  const title =
    existing && !isPlaceholderTaskTitle(existing.title, data.taskId)
      ? existing.title
      : incomingTitle || existing?.title || data.taskId

  // Events reach this map from two orderings (message parts, then the late-event cache), so a stale
  // pre-completion event can apply after the completion did. Only a new SDK run or trigger reopens it.
  const incoming = data.status ?? existing?.status ?? 'pending'
  const status =
    existing &&
    RUN_TASK_TERMINAL_STATUSES.has(existing.status) &&
    !RUN_TASK_TERMINAL_STATUSES.has(incoming) &&
    !runChanged &&
    !triggerChanged
      ? existing.status
      : incoming
  const activeText = data.activeText ?? data.description ?? existing?.activeText

  runTaskMap.set(data.taskId, {
    id: data.taskId,
    toolUseId: existing?.toolUseId ?? data.toolUseId,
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
  const nextState = state ?? {}
  if (data.runId) nextState.runId = data.runId
  if (data.toolUseId) nextState.triggerToolUseId = data.toolUseId
  runStates.set(data.taskId, nextState)
  if (originMessageId) originMessageIds?.set(data.taskId, originMessageId)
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
  let planTasks: AgentStatusTask[] | undefined
  let activeAgentPlanId: string | undefined
  let taskPlanMessageId: string | undefined
  const runTaskMap = new Map<string, AgentRunTask>()
  const runTaskOriginMessageIds = new Map<string, string>()
  const runStates = new Map<string, AgentTaskRunState>()
  const artifactByPath = new Map<string, AgentArtifactFile>()

  for (const message of messages) {
    const parts = messagePartsAt(partsByMessageId, message.id) ?? message.parts ?? []
    parts.forEach((part, partIndex) => {
      if (isDataUIPart(part) && part.type === 'data-agent-task-event') {
        applyAgentTaskEvent(runTaskMap, part.data, message.id, runTaskOriginMessageIds, runStates)
        return
      }

      if (isDataUIPart(part) && part.type === 'data-agent-plan') {
        if (!hasPartParentToolCallId(part)) {
          const planUpdate = getAgentPlanUpdate(part)
          if (planUpdate?.kind === 'entries') {
            planTasks = planUpdate.tasks
            activeAgentPlanId = planUpdate.planId
            taskPlanMessageId = message.id
          } else if (
            planUpdate?.kind === 'removed' &&
            planTasks !== undefined &&
            (planUpdate.planId === undefined || planUpdate.planId === activeAgentPlanId)
          ) {
            planTasks = []
            activeAgentPlanId = undefined
            taskPlanMessageId = message.id
          }
        }
        return
      }

      if (!isToolUIPart(part)) return
      const toolName = getToolNameFromPart(part)
      const fallbackId = getToolCallId(part) ?? `${message.id}-${partIndex}`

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
    applyAgentTaskEvent(runTaskMap, data, undefined, undefined, runStates)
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

  // Spawned runs own IDs shared with task-ledger rows; filter any collision out of the plan.
  const isTaskPlanActive =
    taskPlanMessageId !== undefined && (!liveness || liveness.activeMessageIds.has(taskPlanMessageId))
  const tasks = (planTasks ?? [])
    .filter((task) => !runTaskMap.has(task.id))
    .map(
      (task): AgentStatusTask =>
        !isTaskPlanActive && task.status === 'in_progress'
          ? { ...task, status: 'pending', activeText: undefined }
          : task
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
