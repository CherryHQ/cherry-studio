import * as z from 'zod'

import type { AcpBackgroundTask, AcpSessionUpdate } from '@cherrystudio/agent-runtime-acp/v1'

const taskSnapshotSchema = z.looseObject({
  task_id: z.string().nullish(),
  taskId: z.string().nullish(),
  tool_call_id: z.string().nullish(),
  toolCallId: z.string().nullish(),
  command: z.string().nullish(),
  description: z.string().nullish(),
  title: z.string().nullish(),
  output_file: z.string().nullish(),
  outputFile: z.string().nullish(),
  _meta: z.looseObject({ isReplay: z.boolean().optional() }).nullish()
})

const taskUpdateSchema = taskSnapshotSchema.extend({
  task_snapshot: taskSnapshotSchema.nullish()
})

const taskNotificationSchema = taskUpdateSchema.extend({
  sessionId: z.string(),
  update: taskUpdateSchema.nullish()
})

function firstNonEmpty(...values: unknown[]): string | undefined {
  for (const value of values) {
    const str = nonEmptyString(value)
    if (str) return str
  }
  return undefined
}

function extractTaskNotification(raw: unknown):
  | {
      sessionId: string
      taskId: string
      description: string
      toolCallId?: string
      outputFile?: string
    }
  | undefined {
  const parsed = taskNotificationSchema.safeParse(raw)
  if (!parsed.success) return undefined
  const data = parsed.data
  if (data._meta?.isReplay === true || data.update?._meta?.isReplay === true) return undefined
  const nested = data.update
  const snapshot = nested?.task_snapshot ?? data.task_snapshot
  const taskId = firstNonEmpty(
    snapshot?.task_id,
    snapshot?.taskId,
    nested?.task_id,
    nested?.taskId,
    nested?.tool_call_id,
    nested?.toolCallId,
    data.task_id,
    data.taskId,
    data.tool_call_id,
    data.toolCallId
  )
  if (!taskId) return undefined
  const toolCallId = firstNonEmpty(
    snapshot?.tool_call_id,
    snapshot?.toolCallId,
    nested?.tool_call_id,
    nested?.toolCallId,
    data.tool_call_id,
    data.toolCallId
  )
  const outputFile = firstNonEmpty(
    nested?.output_file,
    nested?.outputFile,
    snapshot?.output_file,
    snapshot?.outputFile,
    data.output_file,
    data.outputFile
  )
  const description =
    firstNonEmpty(
      nested?.description,
      nested?.command,
      nested?.title,
      snapshot?.description,
      snapshot?.command,
      snapshot?.title,
      data.description,
      data.command,
      data.title
    ) ?? taskId
  return {
    sessionId: data.sessionId,
    taskId,
    description,
    ...(toolCallId && { toolCallId }),
    ...(outputFile && { outputFile })
  }
}

type EmitBackgroundTasks = (sessionId: string, tasks: readonly AcpBackgroundTask[]) => void

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

function toolOutputText(
  update: Extract<AcpSessionUpdate, { sessionUpdate: 'tool_call' | 'tool_call_update' }>
): string | undefined {
  if (typeof update.rawOutput === 'string') return nonEmptyString(update.rawOutput)
  if (isPlainRecord(update.rawOutput)) {
    const direct = nonEmptyString(update.rawOutput.text) ?? nonEmptyString(update.rawOutput.output)
    if (direct) return direct
  }
  if (!Array.isArray(update.content)) return undefined
  const parts: string[] = []
  for (const item of update.content) {
    if (item.type === 'content' && item.content.type === 'text') {
      parts.push(item.content.text)
    }
  }
  return nonEmptyString(parts.join('\n'))
}

function extractMonitorTaskId(
  update: Extract<AcpSessionUpdate, { sessionUpdate: 'tool_call' | 'tool_call_update' }>
): string | undefined {
  const rawOutput = isPlainRecord(update.rawOutput) ? update.rawOutput : undefined
  if (rawOutput && nonEmptyString(rawOutput.type) === 'BackgroundTaskStarted') {
    return nonEmptyString(rawOutput.task_id) ?? nonEmptyString(rawOutput.taskId)
  }
  if (rawOutput && nonEmptyString(rawOutput.type)?.toLowerCase() === 'monitor') {
    const id = nonEmptyString(rawOutput.taskId) ?? nonEmptyString(rawOutput.task_id)
    if (id) return id
  }
  const text = toolOutputText(update)
  const match = text ? /monitor started\s*\(\s*task\s+([0-9a-zA-Z_-]+)\s*\)/i.exec(text) : null
  if (match?.[1]) return match[1]
  return undefined
}

function isKillBackgroundTaskTool(
  update: Extract<AcpSessionUpdate, { sessionUpdate: 'tool_call' | 'tool_call_update' }>
): boolean {
  const metaTool = isPlainRecord(update._meta) ? update._meta['x.ai/tool'] : undefined
  const metaName = isPlainRecord(metaTool) ? nonEmptyString(metaTool.name)?.toLowerCase() : undefined
  const name = nonEmptyString(update.name)?.toLowerCase()
  const title = nonEmptyString(update.title)?.toLowerCase()
  return (
    metaName === 'kill_command_or_subagent' ||
    name === 'kill_command_or_subagent' ||
    title === 'kill_command_or_subagent' ||
    Boolean(title?.includes('kill_command_or_subagent'))
  )
}

function extractKilledTaskIds(
  update: Extract<AcpSessionUpdate, { sessionUpdate: 'tool_call' | 'tool_call_update' }>
): string[] {
  if (!isPlainRecord(update.rawInput)) return []
  const ids = new Set<string>()
  for (const key of ['task_id', 'taskId'] as const) {
    const value = nonEmptyString(update.rawInput[key])
    if (value) ids.add(value)
  }
  if (Array.isArray(update.rawInput.task_ids)) {
    for (const item of update.rawInput.task_ids) {
      const value = nonEmptyString(item)
      if (value) ids.add(value)
    }
  }
  return [...ids]
}

function resolveToolDescription(
  update: Extract<AcpSessionUpdate, { sessionUpdate: 'tool_call' | 'tool_call_update' }>,
  fallback: string
): string {
  if (isPlainRecord(update.rawInput)) {
    const command = nonEmptyString(update.rawInput.command) ?? nonEmptyString(update.rawInput.description)
    if (command) return command
  }
  return nonEmptyString(update.title) ?? nonEmptyString(update.name) ?? fallback
}

interface GrokSessionTaskState {
  readonly tasks: Map<string, AcpBackgroundTask>
  readonly toolDescriptions: Map<string, string>
  readonly killToolTasks: Map<string, Set<string>>
}

/**
 * Tracks Grok Build background shells and monitors across private lifecycle notifications
 * (`x.ai/task_backgrounded`, `x.ai/task_completed`) and launch/kill tool receipts.
 */
export class GrokBackgroundTaskTracker {
  private readonly sessions = new Map<string, GrokSessionTaskState>()
  private readonly sessionEmitters = new Map<string, (tasks: readonly AcpBackgroundTask[]) => void>()
  private emitTasks?: EmitBackgroundTasks

  attachEmitter(emitTasks: EmitBackgroundTasks): void {
    this.emitTasks = emitTasks
  }

  attachSessionEmitter(sessionId: string, emitTasks: (tasks: readonly AcpBackgroundTask[]) => void): void {
    this.sessionEmitters.set(sessionId, emitTasks)
  }

  handleBackgroundedNotification(raw: unknown): void {
    const info = extractTaskNotification(raw)
    if (!info) return
    this.upsertTask(info.sessionId, {
      id: info.taskId,
      type: 'local_bash',
      description: info.description,
      ...(info.toolCallId && { toolCallId: info.toolCallId }),
      ...(info.outputFile && { outputFile: info.outputFile })
    })
  }

  handleCompletedNotification(raw: unknown): void {
    const info = extractTaskNotification(raw)
    if (!info) return
    this.removeTask(info.sessionId, info.taskId)
  }

  observeUpdate(sessionId: string, update: AcpSessionUpdate): void {
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return
    const state = this.ensureSession(sessionId)
    const explicitDescription =
      (isPlainRecord(update.rawInput)
        ? (nonEmptyString(update.rawInput.command) ?? nonEmptyString(update.rawInput.description))
        : undefined) ??
      nonEmptyString(update.title) ??
      nonEmptyString(update.name)
    if (explicitDescription) state.toolDescriptions.set(update.toolCallId, explicitDescription)

    const isKill = isKillBackgroundTaskTool(update) || state.killToolTasks.has(update.toolCallId)
    if (isKill) {
      let targetIds = state.killToolTasks.get(update.toolCallId)
      if (!targetIds) {
        targetIds = new Set()
        state.killToolTasks.set(update.toolCallId, targetIds)
      }
      for (const taskId of extractKilledTaskIds(update)) targetIds.add(taskId)
      if (update.status === 'completed') {
        state.killToolTasks.delete(update.toolCallId)
        state.toolDescriptions.delete(update.toolCallId)
        for (const taskId of targetIds) this.removeTask(sessionId, taskId)
      } else if (update.status === 'failed') {
        state.killToolTasks.delete(update.toolCallId)
        state.toolDescriptions.delete(update.toolCallId)
      }
      return
    }

    const taskId = extractMonitorTaskId(update)
    if (taskId) {
      this.upsertTask(sessionId, {
        id: taskId,
        type: 'local_bash',
        description: state.toolDescriptions.get(update.toolCallId) ?? resolveToolDescription(update, taskId),
        toolCallId: update.toolCallId
      })
    }
    if (update.status === 'completed' || update.status === 'failed') {
      state.toolDescriptions.delete(update.toolCallId)
    }
  }

  clearSession(sessionId: string): void {
    const state = this.sessions.get(sessionId)
    const hadTasks = Boolean(state && state.tasks.size > 0)
    this.sessions.delete(sessionId)
    if (hadTasks) this.emitSessionTasks(sessionId, [])
    this.sessionEmitters.delete(sessionId)
  }

  private ensureSession(sessionId: string): GrokSessionTaskState {
    let state = this.sessions.get(sessionId)
    if (!state) {
      state = { tasks: new Map(), toolDescriptions: new Map(), killToolTasks: new Map() }
      this.sessions.set(sessionId, state)
    }
    return state
  }

  private emitSessionTasks(sessionId: string, tasks: readonly AcpBackgroundTask[]): void {
    if (this.emitTasks) this.emitTasks(sessionId, tasks)
    else this.sessionEmitters.get(sessionId)?.(tasks)
  }

  private upsertTask(sessionId: string, task: AcpBackgroundTask): void {
    const { tasks } = this.ensureSession(sessionId)
    const prev = tasks.get(task.id)
    const next: AcpBackgroundTask = {
      id: task.id,
      type: task.type,
      description: task.description || prev?.description || task.id,
      ...((task.toolCallId ?? prev?.toolCallId) && { toolCallId: task.toolCallId ?? prev?.toolCallId }),
      ...((task.outputFile ?? prev?.outputFile) && { outputFile: task.outputFile ?? prev?.outputFile })
    }
    if (
      prev &&
      prev.type === next.type &&
      prev.description === next.description &&
      prev.toolCallId === next.toolCallId &&
      prev.outputFile === next.outputFile
    ) {
      return
    }
    tasks.set(task.id, next)
    this.emitSessionTasks(sessionId, [...tasks.values()])
  }

  private removeTask(sessionId: string, taskId: string): void {
    const state = this.sessions.get(sessionId)
    if (!state || !state.tasks.delete(taskId)) return
    const list = state.tasks.size ? [...state.tasks.values()] : []
    if (state.tasks.size === 0 && state.toolDescriptions.size === 0 && state.killToolTasks.size === 0) {
      this.sessions.delete(sessionId)
    }
    this.emitSessionTasks(sessionId, list)
  }
}

export { taskNotificationSchema as grokTaskNotificationSchema }
