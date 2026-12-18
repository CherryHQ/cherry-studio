import { getToolName, isDataUIPart, isToolUIPart } from 'ai'

import type { CanonicalToolCall } from '@cherrystudio/agent-runtime/tools'
import { type LocalAgentPlanEntry, LocalAgentPlanSchema } from '@shared/ai/localAgent'
import { type DeferredToolResultRef, isDeferredToolOutput, isPersistedToolOutput } from '@shared/ai/transport'
import type { CherryMessagePart } from '@shared/data/types/message'
import { readCherryCallMeta } from '@shared/data/types/uiParts'
import { isPlainRecord } from '@shared/utils/type'

import { normalizeStoredMessagePart } from './legacyPartNormalizer'

export const SYNTHETIC_TASK_PLAN_DATA_ID = 'task-plan'

const PARENT_METADATA_NAMESPACES = ['claude-code', 'cherry'] as const
const PARENT_METADATA_FIELDS = ['providerMetadata', 'callProviderMetadata', 'resultProviderMetadata'] as const
const EXPLICIT_TITLE_KEYS = ['subject', 'task'] as const
const TITLE_KEYS = [...EXPLICIT_TITLE_KEYS, 'description', 'activeForm'] as const
const ID_KEYS = ['id', 'taskId', 'task_id'] as const

type ToolPart = Extract<CherryMessagePart, { type: string; toolCallId: string }>

function hasParentToolCallId(part: CherryMessagePart): boolean {
  const direct = (part as unknown as { parentToolUseId?: unknown }).parentToolUseId
  if (typeof direct === 'string' && direct.length > 0) return true

  for (const field of PARENT_METADATA_FIELDS) {
    const metadata = (part as unknown as Record<string, unknown>)[field]
    if (!isPlainRecord(metadata)) continue
    for (const namespace of PARENT_METADATA_NAMESPACES) {
      const entry = metadata[namespace]
      if (!isPlainRecord(entry)) continue
      const parentId = entry.parentToolCallId ?? entry.parentToolUseId
      if (typeof parentId === 'string' && parentId.length > 0) return true
    }
  }
  return false
}

function asTaskString(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

function firstTaskString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = asTaskString(record[key])
    if (value) return value
  }
  return undefined
}

function normalizeOrdinalTaskId(value: string | undefined): string | undefined {
  if (!value) return undefined
  const trimmed = value.trim()
  if (!/^#?\d+$/.test(trimmed)) return undefined
  return trimmed.startsWith('#') ? trimmed.slice(1) : trimmed
}

function isOrdinalTaskTitle(value: string | undefined): boolean {
  return normalizeOrdinalTaskId(value) !== undefined
}

function isTaskIdEcho(value: string | undefined, taskId: string | undefined): boolean {
  const normalizedValue = normalizeOrdinalTaskId(value)
  const normalizedId = normalizeOrdinalTaskId(taskId)
  return normalizedValue !== undefined && normalizedValue === normalizedId
}

function getTaskId(record: Record<string, unknown>): string | undefined {
  return firstTaskString(record, ID_KEYS)
}

interface GetTaskTitleOptions {
  keys?: readonly string[]
  ignoreIdEchoOf?: string
}

function getTaskTitle(record: Record<string, unknown>, options?: GetTaskTitleOptions): string | undefined {
  const keys = options?.keys ?? TITLE_KEYS
  for (const key of keys) {
    const value = record[key]
    if (isPlainRecord(value)) {
      const nested = getTaskTitle(value, options)
      if (nested) return nested
    }
    const title = asTaskString(value)
    if (!title) continue
    if (key === 'subject' && typeof value === 'string') {
      if (!isTaskIdEcho(title, options?.ignoreIdEchoOf)) return title
      continue
    }
    if (!isOrdinalTaskTitle(title)) return title
  }
  return undefined
}

function getTaskActiveText(record: Record<string, unknown>): string | undefined {
  return firstTaskString(record, ['activeText', 'activeForm', 'description'])
}

function isDeletedTaskStatus(value: unknown): boolean {
  return typeof value === 'string' && value.trim().toLowerCase() === 'deleted'
}

function normalizeTaskStatus(value: unknown): LocalAgentPlanEntry['status'] | undefined {
  switch (value) {
    case 'pending':
      return 'pending'
    case 'in_progress':
    case 'running':
    case 'paused':
      return 'in_progress'
    case 'completed':
      return 'completed'
    case 'error':
    case 'failed':
    case 'killed':
    case 'stopped':
      return 'error'
    default:
      return undefined
  }
}

type TaskPlanToolName = 'TodoWrite' | 'TaskCreate' | 'TaskUpdate' | 'TaskList'

type TaskPlanFamilyToolName = TaskPlanToolName | 'TaskGet'

function resolveCanonicalTool(part: ToolPart): CanonicalToolCall | undefined {
  return readCherryCallMeta(part)?.canonicalTool ?? readCherryCallMeta(normalizeStoredMessagePart(part))?.canonicalTool
}

function resolveTaskPlanFamilyTool(
  part: ToolPart
): { name: TaskPlanFamilyToolName; canonical: CanonicalToolCall } | undefined {
  const canonical = resolveCanonicalTool(part)
  if (!canonical) return undefined
  if (canonical.kind === 'todo_write') return { name: 'TodoWrite', canonical }
  if (canonical.kind === 'task_control') {
    switch (canonical.action) {
      case 'create':
        return { name: 'TaskCreate', canonical }
      case 'update':
        return { name: 'TaskUpdate', canonical }
      case 'get':
        return { name: 'TaskGet', canonical }
      case 'list':
        return { name: 'TaskList', canonical }
      default:
        return undefined
    }
  }
  return undefined
}

function resolveTaskPlanTool(part: ToolPart): { name: TaskPlanToolName; canonical: CanonicalToolCall } | undefined {
  const resolved = resolveTaskPlanFamilyTool(part)
  if (!resolved || resolved.name === 'TaskGet') return undefined
  return { name: resolved.name, canonical: resolved.canonical }
}

function isExplicitlyFailedTaskPlanResult(
  part: ToolPart,
  toolName: TaskPlanFamilyToolName,
  canonical: CanonicalToolCall
): boolean {
  if (canonical.status === 'failed') return true
  const output = 'output' in part && part.output !== undefined ? part.output : canonical.output
  return isExplicitlyFailedTaskPlanOutput(output, toolName)
}

function isExplicitlyFailedTaskPlanOutput(output: unknown, toolName: TaskPlanFamilyToolName): boolean {
  if (!isPlainRecord(output)) return false
  const wrapped = isPlainRecord(output.content) ? output.content : undefined
  if (output.isError === true || wrapped?.isError === true) return true
  return toolName === 'TaskUpdate' && (output.success === false || wrapped?.success === false)
}

function isEligibleTaskPlanToolPart(part: ToolPart, toolName: TaskPlanToolName, canonical: CanonicalToolCall): boolean {
  if (part.state !== 'output-available' && part.state !== 'input-available') return false
  return !isExplicitlyFailedTaskPlanResult(part, toolName, canonical)
}

export function getFailedTaskPlanCanonicalTool(part: CherryMessagePart): CanonicalToolCall | undefined {
  if (!isToolUIPart(part) || part.state !== 'output-available' || ('preliminary' in part && Boolean(part.preliminary)))
    return undefined
  const resolved = resolveTaskPlanFamilyTool(part)
  if (resolved) {
    return isExplicitlyFailedTaskPlanResult(part, resolved.name, resolved.canonical) ? resolved.canonical : undefined
  }
  const rawName = getToolName(part).trim()
  if (rawName === 'todo_write' && 'output' in part && isExplicitlyFailedTaskPlanOutput(part.output, 'TodoWrite')) {
    return { kind: 'todo_write', rawName, todos: [] }
  }
  return undefined
}

function getTaskControlInput(part: ToolPart, canonical: CanonicalToolCall): unknown {
  if (canonical.kind === 'task_control' && canonical.rawInput !== undefined) {
    return canonical.rawInput
  }
  return 'input' in part ? part.input : undefined
}

function getTaskControlOutput(part: ToolPart, canonical: CanonicalToolCall): unknown {
  if ('output' in part && part.output !== undefined) return part.output
  return canonical.kind === 'task_control' ? canonical.output : undefined
}

function hasNonEmptyRawTodoInput(part: ToolPart): boolean {
  if (!('input' in part) || !isPlainRecord(part.input)) return false
  for (const key of ['todos', 'items', 'steps'] as const) {
    const raw = part.input[key]
    if (Array.isArray(raw) && raw.length > 0) return true
  }
  return false
}

function getTodoSnapshotEntries(part: ToolPart, canonical: CanonicalToolCall): LocalAgentPlanEntry[] | undefined {
  if (canonical.kind !== 'todo_write') return undefined
  if (part.state !== 'output-available' && part.state !== 'input-available') return undefined

  const entries: LocalAgentPlanEntry[] = canonical.todos.flatMap((todo, index) => {
    const content = todo.content.trim()
    if (!content) return []
    const activeForm =
      typeof todo.activeForm === 'string' && todo.activeForm.trim() ? todo.activeForm.trim() : undefined

    return [
      {
        id: `todo:${index}:${content}`,
        content,
        status: normalizeTaskStatus(todo.status) ?? 'pending',
        ...(activeForm ? { activeForm } : {})
      }
    ]
  })

  // Guard against upstream normalizers dropping unparseable items into `todos: []`:
  // only an actually empty snapshot may clear an existing or native plan.
  if (entries.length === 0 && (part.state === 'input-available' || hasNonEmptyRawTodoInput(part))) {
    return undefined
  }
  return entries
}

// Keep missing titles distinct from real titles that happen to equal their task ID.
type LedgerTask = Pick<LocalAgentPlanEntry, 'status' | 'activeForm'> & { id: string; content?: string }

function getNextTaskOrdinalId(taskMap: ReadonlyMap<string, LedgerTask>): string {
  for (let index = 1; index <= taskMap.size + 1; index += 1) {
    const id = String(index)
    if (!taskMap.has(id)) return id
  }
  return String(taskMap.size + 1)
}

interface TaskPlanLedgerState {
  tasks: Map<string, LedgerTask>
  currentPlanTaskIds?: Set<string>
  planMessageId?: string
}

function applyTaskLedgerPart(
  state: TaskPlanLedgerState,
  part: ToolPart,
  canonical: CanonicalToolCall,
  fallbackId: string,
  toolName: Exclude<TaskPlanToolName, 'TodoWrite'>,
  messageId: string,
  resolveDeferredOutput?: (ref: DeferredToolResultRef) => unknown
): 'applied' | 'ignored' | 'unresolved-deferred' {
  const taskMap = state.tasks
  const input = getTaskControlInput(part, canonical)
  const rawOutput = getTaskControlOutput(part, canonical)
  let output = rawOutput
  if (part.state === 'output-available' && isDeferredToolOutput(rawOutput)) {
    const resolved = resolveDeferredOutput?.(rawOutput.$deferredToolResult)
    if (resolved !== undefined) {
      if (isExplicitlyFailedTaskPlanOutput(resolved, toolName)) return 'ignored'
      output = resolved
    } else if (toolName === 'TaskList') {
      return 'unresolved-deferred'
    }
  }

  if (toolName === 'TaskCreate') {
    const inputRecord = isPlainRecord(input) ? input : {}
    if (part.state === 'input-available' && !getTaskTitle(inputRecord) && !getTaskActiveText(inputRecord)) {
      return 'ignored'
    }
    const currentPlanCompleted = taskMap.size > 0 && taskMap.values().every((task) => task.status === 'completed')
    const startsFreshPlan =
      currentPlanCompleted || (state.planMessageId !== undefined && state.planMessageId !== messageId)

    if (startsFreshPlan) {
      taskMap.clear()
      state.currentPlanTaskIds = undefined
    }
    state.planMessageId = messageId

    // An offloaded creation has no authoritative id yet; never invent an ordinal for it.
    if (isDeferredToolOutput(output) || isPersistedToolOutput(output)) {
      return startsFreshPlan ? 'applied' : 'ignored'
    }

    if (taskMap.size === 0) state.currentPlanTaskIds ??= new Set()
    const outputRecord = isPlainRecord(output) ? output : {}
    const outputTask = isPlainRecord(outputRecord.task) ? outputRecord.task : undefined
    const outputTextId =
      typeof output === 'string' ? output.match(/^Task #(\S+) created successfully:/)?.[1] : undefined
    const id =
      (outputTask ? getTaskId(outputTask) : undefined) ?? outputTextId ?? getNextTaskOrdinalId(taskMap) ?? fallbackId
    const content =
      (outputTask ? getTaskTitle(outputTask, { keys: EXPLICIT_TITLE_KEYS, ignoreIdEchoOf: id }) : undefined) ??
      getTaskTitle(inputRecord, { keys: EXPLICIT_TITLE_KEYS }) ??
      (outputTask ? getTaskTitle(outputTask, { ignoreIdEchoOf: id }) : undefined) ??
      getTaskTitle(inputRecord)
    const activeForm = getTaskActiveText(inputRecord)
    taskMap.set(id, {
      id,
      content,
      status: 'pending',
      ...(activeForm ? { activeForm } : {})
    })
    state.currentPlanTaskIds?.add(id)
    return 'applied'
  }

  if (toolName === 'TaskUpdate') {
    const inputRecord = isPlainRecord(input) ? input : {}
    const explicitId = getTaskId(inputRecord) ?? (isPlainRecord(output) ? getTaskId(output) : undefined)
    const id = explicitId ?? fallbackId
    const taskStatus = inputRecord.status ?? (isPlainRecord(output) ? output.status : undefined)
    if (isDeletedTaskStatus(taskStatus)) {
      if (part.state !== 'output-available') return 'ignored'
      const deleted = (isPlainRecord(output) && output.success === true) || output === `Updated task #${id} deleted`
      if (!deleted) return 'ignored'
      taskMap.delete(id)
      state.currentPlanTaskIds?.delete(id)
      return 'applied'
    }
    const existing = taskMap.get(id)
    const status = normalizeTaskStatus(inputRecord.status)
    const explicitTitle = getTaskTitle(inputRecord)
    const explicitActiveText = getTaskActiveText(inputRecord)
    if (!explicitId && !status && !explicitTitle && !explicitActiveText) return 'ignored'
    state.planMessageId ??= messageId
    // Description and spinner text can supply a missing title, but they do not rename a task.
    const content =
      getTaskTitle(inputRecord, {
        keys: existing?.content ? EXPLICIT_TITLE_KEYS : TITLE_KEYS,
        ignoreIdEchoOf: id
      }) ?? existing?.content
    const activeForm = explicitActiveText ?? existing?.activeForm
    taskMap.set(id, {
      id,
      content,
      status: status ?? existing?.status ?? 'pending',
      ...(activeForm ? { activeForm } : {})
    })
    return 'applied'
  }

  if (toolName === 'TaskList') {
    if (part.state !== 'output-available') return 'ignored'

    let rows: unknown[]
    if (isPlainRecord(output) && Array.isArray(output.tasks)) {
      rows = output.tasks
    } else if (typeof output === 'string' && /^no tasks found\b/i.test(output.trim())) {
      rows = []
    } else {
      return 'ignored'
    }

    state.planMessageId ??= messageId
    const snapshotTaskIds = new Set<string>()
    for (const task of rows) {
      if (!isPlainRecord(task)) continue
      const id = getTaskId(task)
      if (!id) continue
      snapshotTaskIds.add(id)
      if (isDeletedTaskStatus(task.status)) {
        taskMap.delete(id)
        state.currentPlanTaskIds?.delete(id)
        continue
      }
      const existing = taskMap.get(id)
      const content =
        getTaskTitle(task, {
          keys: existing?.content ? EXPLICIT_TITLE_KEYS : TITLE_KEYS,
          ignoreIdEchoOf: id
        }) ?? existing?.content
      if (!existing && !content && isOrdinalTaskTitle(id)) continue
      if (state.currentPlanTaskIds && !state.currentPlanTaskIds.has(id)) continue
      taskMap.set(id, {
        id,
        content,
        status: normalizeTaskStatus(task.status) ?? 'pending'
      })
    }
    for (const id of taskMap.keys()) {
      if (!snapshotTaskIds.has(id)) {
        taskMap.delete(id)
        state.currentPlanTaskIds?.delete(id)
      }
    }
    return 'applied'
  }

  return 'ignored'
}

export function hasTaskPlanToolPart(parts: readonly CherryMessagePart[]): {
  hasAny: boolean
  hasIncrementalLedger: boolean
} {
  let hasAny = false
  let hasIncrementalLedger = false
  for (const part of parts) {
    if (!isToolUIPart(part) || hasParentToolCallId(part)) continue
    const resolved = resolveTaskPlanTool(part)
    if (!resolved) continue
    hasAny = true
    if (resolved.name !== 'TodoWrite') {
      hasIncrementalLedger = true
      break
    }
  }
  return { hasAny, hasIncrementalLedger }
}

export interface AppliedTaskPlanMessage {
  writer: 'tool' | 'native' | 'none'
  entries?: LocalAgentPlanEntry[]
  hasUnresolvedDeferred?: boolean
}

export function createTaskPlanProjector(options?: { resolveDeferredOutput?: (ref: DeferredToolResultRef) => unknown }) {
  const ledgerState: TaskPlanLedgerState = { tasks: new Map() }
  let snapshotEntries: LocalAgentPlanEntry[] | undefined
  let isNativePlanOwner = false
  let activeNativePlanId: string | undefined

  function advanceMessage(
    messageId: string,
    parts: readonly CherryMessagePart[]
  ): { writer: 'tool' | 'native' | 'none'; hasUnresolvedDeferred: boolean } {
    let hasUnresolvedDeferred = false
    let writer: 'tool' | 'native' | 'none' = 'none'

    for (let partIndex = 0; partIndex < parts.length; partIndex += 1) {
      const part = parts[partIndex]
      if (hasParentToolCallId(part)) continue

      if (isDataUIPart(part) && part.type === 'data-agent-plan') {
        const planId = 'id' in part && typeof part.id === 'string' ? part.id : undefined
        if (planId === SYNTHETIC_TASK_PLAN_DATA_ID) continue
        const parsed = LocalAgentPlanSchema.safeParse(part.data)
        if (!parsed.success) continue

        if (parsed.data.removed === true) {
          if (
            isNativePlanOwner &&
            snapshotEntries !== undefined &&
            (planId === undefined || planId === activeNativePlanId)
          ) {
            snapshotEntries = []
            isNativePlanOwner = false
            activeNativePlanId = undefined
            writer = 'native'
            hasUnresolvedDeferred = false
          }
          continue
        }

        if (Array.isArray(parsed.data.entries)) {
          snapshotEntries = parsed.data.entries
          isNativePlanOwner = true
          activeNativePlanId = planId
          writer = 'native'
          hasUnresolvedDeferred = false
        }
        continue
      }

      if (!isToolUIPart(part)) continue
      const resolved = resolveTaskPlanTool(part)
      if (!resolved || !isEligibleTaskPlanToolPart(part, resolved.name, resolved.canonical)) continue

      const terminal = part.state === 'output-available' && !('preliminary' in part && Boolean(part.preliminary))
      const fallbackId = part.toolCallId || `${messageId}-${partIndex}`
      if (resolved.name === 'TodoWrite') {
        const entries = getTodoSnapshotEntries(part, resolved.canonical)
        if (entries !== undefined) {
          if (terminal) hasUnresolvedDeferred = false
          snapshotEntries = entries
          isNativePlanOwner = false
          activeNativePlanId = undefined
          writer = 'tool'
        }
        continue
      }

      const ledgerResult = applyTaskLedgerPart(
        ledgerState,
        part,
        resolved.canonical,
        fallbackId,
        resolved.name,
        messageId,
        options?.resolveDeferredOutput
      )
      if (ledgerResult === 'unresolved-deferred') {
        hasUnresolvedDeferred = true
      } else if (ledgerResult === 'applied') {
        if (resolved.name === 'TaskList' && ledgerState.currentPlanTaskIds === undefined && terminal) {
          hasUnresolvedDeferred = false
        }
        snapshotEntries = undefined
        isNativePlanOwner = false
        activeNativePlanId = undefined
        writer = 'tool'
      }
    }

    return { writer, hasUnresolvedDeferred }
  }

  return {
    replayMessage(messageId: string, parts: readonly CherryMessagePart[]): void {
      advanceMessage(messageId, parts)
    },
    applyMessage(messageId: string, parts: readonly CherryMessagePart[]): AppliedTaskPlanMessage {
      const { writer, hasUnresolvedDeferred } = advanceMessage(messageId, parts)
      const outcome: AppliedTaskPlanMessage = { writer }
      if (writer === 'tool') {
        outcome.entries =
          snapshotEntries ??
          Array.from(ledgerState.tasks.values(), (task) => ({
            ...task,
            content: task.content ?? task.id
          }))
      }
      if (hasUnresolvedDeferred) outcome.hasUnresolvedDeferred = true
      return outcome
    }
  }
}

export interface LegacyTaskPlanHistoryItem {
  id: string
  role: string
  parts?: CherryMessagePart[]
  partIds?: string[]
  partPositions?: (number | null)[]
}

function hasSyntheticTaskPlanPart(parts: readonly CherryMessagePart[]): boolean {
  return parts.some(
    (part) => part.type === 'data-agent-plan' && 'id' in part && part.id === SYNTHETIC_TASK_PLAN_DATA_ID
  )
}

/**
 * Pass items in oldest-to-newest session order. Synthetic data-agent-plan parts
 * are appended in place without reordering the items.
 */
export function synthesizeLegacyHistoryTaskPlans<T extends LegacyTaskPlanHistoryItem>(
  items: readonly T[],
  readPrior?: () => readonly LegacyTaskPlanHistoryItem[],
  readProjectionParts?: (
    messageId: string,
    parts: CherryMessagePart[],
    partIds?: readonly string[]
  ) => readonly CherryMessagePart[]
): void {
  const needsProjection =
    Boolean(readPrior || readProjectionParts) &&
    items.some(
      (item) =>
        item.role === 'assistant' &&
        Array.isArray(item.parts) &&
        item.parts.length > 0 &&
        !hasSyntheticTaskPlanPart(item.parts) &&
        hasTaskPlanToolPart(item.parts).hasIncrementalLedger
    )
  const priorItems = needsProjection && readPrior ? readPrior() : []
  const priorCount = priorItems.length
  const ordered = priorCount > 0 ? [...priorItems, ...items] : items

  const projector = createTaskPlanProjector()
  for (const [index, item] of ordered.entries()) {
    if (item.role !== 'assistant' || !Array.isArray(item.parts) || item.parts.length === 0) continue

    const projectionParts =
      needsProjection && readProjectionParts ? readProjectionParts(item.id, item.parts, item.partIds) : item.parts
    if (index < priorCount || hasSyntheticTaskPlanPart(item.parts)) {
      projector.replayMessage(item.id, projectionParts)
      continue
    }

    const outcome = projector.applyMessage(item.id, projectionParts)
    if (outcome.writer !== 'tool' || outcome.entries === undefined) continue

    item.parts = [
      ...item.parts,
      {
        type: 'data-agent-plan',
        id: SYNTHETIC_TASK_PLAN_DATA_ID,
        data: { entries: outcome.entries }
      }
    ]
    if (Array.isArray(item.partIds)) {
      item.partIds = [...item.partIds, `${SYNTHETIC_TASK_PLAN_DATA_ID}:${item.id}`]
    }
    if (Array.isArray(item.partPositions)) {
      item.partPositions = [...item.partPositions, null]
    }
  }
}
