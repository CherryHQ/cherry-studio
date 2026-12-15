import { getToolName, isDataUIPart, isToolUIPart } from 'ai'

import type { CanonicalToolCall } from '@cherrystudio/agent-runtime/tools'
import { type LocalAgentPlanEntry, LocalAgentPlanSchema } from '@shared/ai/localAgent'
import { type DeferredToolResultRef, isDeferredToolOutput } from '@shared/ai/transport'
import type { CherryMessagePart } from '@shared/data/types/message'
import { readCherryCallMeta } from '@shared/data/types/uiParts'
import { isPlainRecord } from '@shared/utils/type'

import { normalizeStoredMessagePart } from './legacyPartNormalizer'

export const SYNTHETIC_TASK_PLAN_DATA_ID = 'task-plan'

const PARENT_METADATA_NAMESPACES = ['claude-code', 'cherry'] as const
const PARENT_METADATA_FIELDS = ['providerMetadata', 'callProviderMetadata', 'resultProviderMetadata'] as const
const TITLE_KEYS = ['subject', 'task', 'description', 'activeForm'] as const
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

function isOrdinalTaskTitle(value: string | undefined): boolean {
  return !!value && /^#?\d+$/.test(value.trim())
}

function getTaskId(record: Record<string, unknown>): string | undefined {
  return firstTaskString(record, ID_KEYS)
}

function getTaskTitle(record: Record<string, unknown>, fallback?: string): string | undefined {
  for (const key of TITLE_KEYS) {
    const value = record[key]
    if (isPlainRecord(value)) {
      const nested = getTaskTitle(value)
      if (nested && !isOrdinalTaskTitle(nested)) return nested
    }
    const title = asTaskString(value)
    if (title && !isOrdinalTaskTitle(title)) return title
  }
  return fallback && !isOrdinalTaskTitle(fallback) ? fallback : undefined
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

function getNextTaskOrdinalId(taskMap: ReadonlyMap<string, LocalAgentPlanEntry>): string {
  for (let index = 1; index <= taskMap.size + 1; index += 1) {
    const id = String(index)
    if (!taskMap.has(id)) return id
  }
  return String(taskMap.size + 1)
}

interface TaskPlanLedgerState {
  tasks: Map<string, LocalAgentPlanEntry>
  currentPlanTaskIds?: Set<string>
  planMessageId?: string
  listSnapshotMessageId?: string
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

    const inputRecord = isPlainRecord(input) ? input : {}
    const outputRecord = isPlainRecord(output) ? output : {}
    const outputTask = isPlainRecord(outputRecord.task) ? outputRecord.task : undefined
    const outputTextId =
      typeof output === 'string' ? output.match(/^Task #(\S+) created successfully:/)?.[1] : undefined
    const id =
      (outputTask ? getTaskId(outputTask) : undefined) ?? outputTextId ?? getNextTaskOrdinalId(taskMap) ?? fallbackId
    const content = (outputTask ? getTaskTitle(outputTask) : undefined) ?? getTaskTitle(inputRecord, id) ?? id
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
    const id = getTaskId(inputRecord) ?? (isPlainRecord(output) ? getTaskId(output) : undefined) ?? fallbackId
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
    const content = getTaskTitle(inputRecord, existing?.content ?? id) ?? existing?.content ?? id
    const activeForm = getTaskActiveText(inputRecord) ?? existing?.activeForm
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

    if (state.currentPlanTaskIds === undefined && state.listSnapshotMessageId === undefined) {
      state.listSnapshotMessageId = messageId
    }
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
      const content = getTaskTitle(task, id)
      if (!content) continue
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

  return {
    applyMessage(messageId: string, parts: readonly CherryMessagePart[]): AppliedTaskPlanMessage {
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

      const outcome: AppliedTaskPlanMessage = { writer }
      if (writer === 'tool') outcome.entries = snapshotEntries ?? Array.from(ledgerState.tasks.values())
      if (hasUnresolvedDeferred) outcome.hasUnresolvedDeferred = true
      return outcome
    }
  }
}

export interface LegacyTaskPlanHistoryItem {
  id: string
  role: string
  createdAt?: number | string | null
  parts?: CherryMessagePart[]
  partIds?: string[]
  partPositions?: (number | null)[]
}

function toTimestamp(value: number | string | null | undefined): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

export function synthesizeLegacyHistoryTaskPlans<T extends LegacyTaskPlanHistoryItem>(items: readonly T[]): void {
  const ordered = items.map((item, index) => ({ item, index }))
  ordered.sort((left, right) => {
    const leftTime = toTimestamp(left.item.createdAt)
    const rightTime = toTimestamp(right.item.createdAt)
    if (leftTime !== undefined && rightTime !== undefined && leftTime !== rightTime) {
      return leftTime - rightTime
    }
    if (
      left.item.createdAt !== undefined &&
      right.item.createdAt !== undefined &&
      left.item.createdAt !== right.item.createdAt
    ) {
      const a = String(left.item.createdAt)
      const b = String(right.item.createdAt)
      if (a !== b) return a < b ? -1 : 1
    }
    if (left.item.id !== right.item.id) return left.item.id < right.item.id ? -1 : 1
    return left.index - right.index
  })

  const projector = createTaskPlanProjector()
  for (const { item } of ordered) {
    if (item.role !== 'assistant' || !Array.isArray(item.parts) || item.parts.length === 0) continue

    const outcome = projector.applyMessage(item.id, item.parts)
    if (outcome.writer !== 'tool' || outcome.entries === undefined) continue

    const hasSyntheticPlan = item.parts.some(
      (part) => part.type === 'data-agent-plan' && 'id' in part && part.id === SYNTHETIC_TASK_PLAN_DATA_ID
    )
    if (hasSyntheticPlan) continue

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
