import { useSyncExternalStore } from 'react'

import type {
  AgentWorkspaceSourcePrepareContext,
  AgentWorkspaceSourcePrepared,
  AgentWorkspaceSourceProgress
} from '@cherrystudio/plugin-sdk/ui/agent'
import { loggerService } from '@logger'
import { dataApiService } from '@renderer/data/DataApiService'
import { invalidateDataApiCache } from '@renderer/data/hooks/useDataApi'
import { ipcApi } from '@renderer/ipc'
import {
  type AgentWorkspaceEntity,
  parseWorkspaceIcon,
  type UpdateAgentWorkspaceDto
} from '@shared/data/api/schemas/agentWorkspaces'
import { type AbsoluteFilePath, AbsoluteFilePathSchema } from '@shared/types/file'
import { workspaceRegistrationEdits } from '@shared/utils/workspaceRegistrationEdits'

import {
  classifyWorkspaceCreationError,
  isWorkspaceCreationAbortError,
  sanitizeWorkspaceCreationLogText,
  type WorkspaceCreationErrorCategory
} from './workspaceCreationErrors'

const logger = loggerService.withContext('WorkspaceCreationTaskService')

export const MAX_WORKSPACE_CREATION_LOG_LINES = 150
const DEFAULT_SUCCEEDED_AUTO_DISMISS_MS = 6_000

export type WorkspaceCreationTaskStatus = 'running' | 'succeeded' | 'failed'
export type WorkspaceCreationTaskPhase = 'preparing' | 'registering' | 'done'

export interface WorkspaceCreationEditDraft {
  readonly sourceKey: string
  readonly name: string
  readonly isNameManuallyEdited: boolean
  readonly icon: string | null
  readonly isIconManuallyEdited: boolean
  readonly sourceFormState?: unknown
  readonly replaceTaskId: string
}

export interface WorkspaceCreationTaskView {
  readonly id: string
  readonly operationId: string
  readonly name: string
  readonly icon: string | null
  readonly targetPathPreview?: string
  readonly status: WorkspaceCreationTaskStatus
  readonly phase: WorkspaceCreationTaskPhase
  readonly statusLine?: string
  readonly percent?: number
  readonly logLines: readonly string[]
  readonly logsExpanded: boolean
  readonly errorCategory?: WorkspaceCreationErrorCategory
  readonly errorMessageKey?: string
  readonly rawError?: string
  readonly workspace?: AgentWorkspaceEntity
  readonly autoSelected?: boolean
  readonly canSwitch?: boolean
  readonly createdAt: number
  readonly updatedAt: number
}

export interface PendingWorkspaceCreationEdit {
  readonly taskId: string
  readonly draft: WorkspaceCreationEditDraft
  readonly onCreated?: (workspace: AgentWorkspaceEntity) => void | Promise<void>
  readonly shouldAutoSelect?: () => boolean
}

export interface WorkspaceCreationTasksSnapshot {
  readonly tasks: readonly WorkspaceCreationTaskView[]
  readonly pendingEdit: PendingWorkspaceCreationEdit | null
}

export interface StartWorkspaceCreationTaskInput {
  readonly sourceKey: string
  readonly name: string
  readonly trimmedName: string
  readonly isNameManuallyEdited: boolean
  readonly icon: string | null
  readonly isIconManuallyEdited: boolean
  readonly targetPathPreview?: string
  readonly sourceFormState?: unknown
  readonly replaceTaskId?: string
  readonly prepare: (
    signal: AbortSignal,
    context?: AgentWorkspaceSourcePrepareContext
  ) => Promise<AgentWorkspaceSourcePrepared>
  readonly onCreated?: (workspace: AgentWorkspaceEntity) => void | Promise<void>
  readonly shouldAutoSelect?: () => boolean
}

export interface WorkspaceCreationTaskServiceDeps {
  readonly registerWorkspace?: (input: {
    readonly path: AbsoluteFilePath
    readonly name: string
    readonly icon: string | null
  }) => Promise<AgentWorkspaceEntity>
  readonly patchWorkspace?: (workspaceId: string, body: UpdateAgentWorkspaceDto) => Promise<AgentWorkspaceEntity>
  readonly invalidateCache?: () => Promise<void>
  readonly createOperationId?: () => string
  readonly now?: () => number
  readonly autoDismissMs?: number
}

interface TaskRecord {
  view: WorkspaceCreationTaskView
  readonly input: StartWorkspaceCreationTaskInput
  readonly targetPathKey: string | null
  controller: AbortController | null
  dismissTimer: ReturnType<typeof setTimeout> | null
  runToken: number
}

/** Only an omitted edit lets the plugin suggest an icon. An explicit null always restores automatic mode. */
export function resolveWorkspaceCreationIcon(
  editedIcon: string | null | undefined,
  draftIcon?: string | null,
  preparedIcon?: string
): string | null {
  if (editedIcon !== undefined) return editedIcon
  for (const suggestion of [preparedIcon, draftIcon]) {
    if (!suggestion) continue
    // Only an explicit choice may pin a local file. Suggestions cannot turn off discovery this way.
    const parsed = parseWorkspaceIcon(suggestion)
    if (parsed && parsed.kind !== 'project') return suggestion.trim()
  }
  return null
}

function normalizeTargetPathKey(targetPath: string | undefined): string | null {
  const trimmed = targetPath?.trim()
  if (!trimmed) return null
  return trimmed.replace(/[\\/]+$/, '').toLowerCase()
}

function isWindowsStylePath(targetPath: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(targetPath) || targetPath.startsWith('\\\\')
}

function getPathBasename(targetPath: string): string {
  const winStyle = isWindowsStylePath(targetPath)
  const normalized = winStyle ? targetPath.replace(/[\\/]+$/, '') : targetPath.replace(/\/+$/, '')
  const separatorIndex = winStyle
    ? Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'))
    : normalized.lastIndexOf('/')
  return separatorIndex >= 0 ? normalized.slice(separatorIndex + 1) || targetPath : normalized || targetPath
}

function clampPercent(value: number | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.max(0, Math.min(100, Math.round(value)))
}

function appendBoundedLogLines(
  existing: readonly string[],
  incoming: readonly string[] | undefined
): readonly string[] {
  if (!incoming || incoming.length === 0) return existing
  const cleaned = incoming.map((line) => sanitizeWorkspaceCreationLogText(line)).filter(Boolean)
  if (cleaned.length === 0) return existing
  const combined = [...existing, ...cleaned]
  if (combined.length <= MAX_WORKSPACE_CREATION_LOG_LINES) return combined
  return combined.slice(combined.length - MAX_WORKSPACE_CREATION_LOG_LINES)
}

export class WorkspaceCreationTaskService {
  private readonly records = new Map<string, TaskRecord>()
  private readonly listeners = new Set<() => void>()
  private pendingEdit: PendingWorkspaceCreationEdit | null = null
  private snapshot: WorkspaceCreationTasksSnapshot = { tasks: [], pendingEdit: null }
  private taskSeq = 0
  private runSeq = 0

  private readonly registerWorkspace: NonNullable<WorkspaceCreationTaskServiceDeps['registerWorkspace']>
  private readonly patchWorkspace: NonNullable<WorkspaceCreationTaskServiceDeps['patchWorkspace']>
  private readonly invalidateCache: NonNullable<WorkspaceCreationTaskServiceDeps['invalidateCache']>
  private readonly createOperationId: NonNullable<WorkspaceCreationTaskServiceDeps['createOperationId']>
  private readonly now: NonNullable<WorkspaceCreationTaskServiceDeps['now']>
  private readonly autoDismissMs: number

  constructor(deps: WorkspaceCreationTaskServiceDeps = {}) {
    this.registerWorkspace = deps.registerWorkspace ?? ((input) => ipcApi.request('ai.agent.workspace.register', input))
    this.patchWorkspace =
      deps.patchWorkspace ??
      ((workspaceId, body) =>
        dataApiService.patch(`/agent-workspaces/${encodeURIComponent(workspaceId)}`, {
          body
        }))
    this.invalidateCache =
      deps.invalidateCache ??
      (() => invalidateDataApiCache(['/agent-workspaces', '/agent-sessions', '/agent-sessions/*']))
    this.createOperationId = deps.createOperationId ?? (() => crypto.randomUUID())
    this.now = deps.now ?? (() => Date.now())
    this.autoDismissMs = deps.autoDismissMs ?? DEFAULT_SUCCEEDED_AUTO_DISMISS_MS
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  readonly getSnapshot = (): WorkspaceCreationTasksSnapshot => this.snapshot

  startTask(input: StartWorkspaceCreationTaskInput): { readonly taskId: string; readonly deduplicated: boolean } {
    if (input.replaceTaskId) {
      this.dismissTask(input.replaceTaskId, { silent: true })
    }

    const targetPathKey = normalizeTargetPathKey(input.targetPathPreview)
    if (targetPathKey) {
      const existingRunning = [...this.records.values()].find(
        (record) => record.view.status === 'running' && record.targetPathKey === targetPathKey
      )
      if (existingRunning) {
        this.focusTask(existingRunning.view.id)
        return { taskId: existingRunning.view.id, deduplicated: true }
      }
    }

    const id = `ws-create-${++this.taskSeq}`
    const operationId = this.createOperationId()
    const timestamp = this.now()
    const controller = new AbortController()
    const runToken = ++this.runSeq

    const record: TaskRecord = {
      view: {
        id,
        operationId,
        name: input.name,
        icon: input.icon,
        ...(input.targetPathPreview ? { targetPathPreview: input.targetPathPreview } : {}),
        status: 'running',
        phase: 'preparing',
        logLines: [],
        logsExpanded: false,
        createdAt: timestamp,
        updatedAt: timestamp
      },
      input,
      targetPathKey,
      controller,
      dismissTimer: null,
      runToken
    }

    this.records.set(id, record)
    this.publish()
    void this.executeRecord(record, runToken, controller)
    return { taskId: id, deduplicated: false }
  }

  cancelTask(taskId: string): boolean {
    const record = this.records.get(taskId)
    if (!record || record.view.status !== 'running' || record.view.phase === 'registering') return false
    this.clearDismissTimer(record)
    record.runToken = ++this.runSeq
    record.controller?.abort()
    record.controller = null
    this.records.delete(taskId)
    if (this.pendingEdit?.taskId === taskId) {
      this.pendingEdit = null
    }
    this.publish()
    return true
  }

  retryTask(taskId: string): boolean {
    const record = this.records.get(taskId)
    if (!record || record.view.status !== 'failed') return false

    if (record.targetPathKey) {
      const conflictRunning = [...this.records.values()].find(
        (candidate) =>
          candidate.view.id !== taskId &&
          candidate.view.status === 'running' &&
          candidate.targetPathKey === record.targetPathKey
      )
      if (conflictRunning) {
        this.focusTask(conflictRunning.view.id)
        return false
      }
    }

    this.clearDismissTimer(record)
    if (this.pendingEdit?.taskId === taskId) {
      this.pendingEdit = null
    }
    const operationId = this.createOperationId()
    const controller = new AbortController()
    const runToken = ++this.runSeq
    record.controller = controller
    record.runToken = runToken
    record.view = {
      ...record.view,
      operationId,
      status: 'running',
      phase: 'preparing',
      statusLine: undefined,
      percent: undefined,
      logLines: [],
      errorCategory: undefined,
      errorMessageKey: undefined,
      rawError: undefined,
      workspace: undefined,
      autoSelected: undefined,
      canSwitch: undefined,
      updatedAt: this.now()
    }
    this.publish()
    void this.executeRecord(record, runToken, controller)
    return true
  }

  toggleTaskLogs(taskId: string): void {
    const record = this.records.get(taskId)
    if (!record) return
    const nextExpanded = !record.view.logsExpanded
    record.view = {
      ...record.view,
      logsExpanded: nextExpanded,
      updatedAt: this.now()
    }
    if (record.view.status === 'succeeded') {
      if (nextExpanded) {
        this.clearDismissTimer(record)
      } else {
        this.scheduleAutoDismiss(record)
      }
    }
    this.publish()
  }

  focusTask(taskId: string): void {
    const record = this.records.get(taskId)
    if (!record) return
    this.clearDismissTimer(record)
    if (!record.view.logsExpanded) {
      record.view = {
        ...record.view,
        logsExpanded: true,
        updatedAt: this.now()
      }
    }
    this.publish()
  }

  async switchToTaskWorkspace(taskId: string): Promise<void> {
    const record = this.records.get(taskId)
    if (!record || record.view.status !== 'succeeded' || !record.view.workspace || !record.input.onCreated) {
      return
    }
    const workspace = record.view.workspace
    await record.input.onCreated(workspace)
    this.dismissTask(taskId)
  }

  requestEditTask(taskId: string): boolean {
    const record = this.records.get(taskId)
    if (!record || record.view.status !== 'failed') return false
    this.pendingEdit = {
      taskId,
      draft: {
        sourceKey: record.input.sourceKey,
        name: record.input.isNameManuallyEdited ? record.input.trimmedName : record.input.name,
        isNameManuallyEdited: record.input.isNameManuallyEdited,
        icon: record.input.icon,
        isIconManuallyEdited: record.input.isIconManuallyEdited,
        sourceFormState: record.input.sourceFormState,
        replaceTaskId: taskId
      },
      onCreated: record.input.onCreated,
      shouldAutoSelect: record.input.shouldAutoSelect
    }
    this.publish()
    return true
  }

  clearPendingEdit(): void {
    if (!this.pendingEdit) return
    this.pendingEdit = null
    this.publish()
  }

  dismissTask(taskId: string, opts?: { readonly silent?: boolean }): void {
    const record = this.records.get(taskId)
    if (!record) return
    this.clearDismissTimer(record)
    record.runToken = ++this.runSeq
    record.controller?.abort()
    record.controller = null
    this.records.delete(taskId)
    if (this.pendingEdit?.taskId === taskId) {
      this.pendingEdit = null
    }
    if (!opts?.silent) {
      this.publish()
    }
  }

  reset(): void {
    for (const record of this.records.values()) {
      this.clearDismissTimer(record)
      record.runToken = ++this.runSeq
      record.controller?.abort()
      record.controller = null
    }
    this.records.clear()
    this.pendingEdit = null
    this.publish()
  }

  private async executeRecord(record: TaskRecord, runToken: number, controller: AbortController): Promise<void> {
    const isStale = () => controller.signal.aborted || this.records.get(record.view.id)?.runToken !== runToken

    const applyProgress = (update: AgentWorkspaceSourceProgress) => {
      if (isStale()) return
      const nextStatusLine =
        update.statusLine !== undefined ? sanitizeWorkspaceCreationLogText(update.statusLine) : record.view.statusLine
      const nextPercent = update.percent !== undefined ? clampPercent(update.percent) : record.view.percent
      const nextLogLines = appendBoundedLogLines(record.view.logLines, update.logLines)
      record.view = {
        ...record.view,
        ...(nextStatusLine !== undefined ? { statusLine: nextStatusLine } : {}),
        ...(nextPercent !== undefined ? { percent: nextPercent } : {}),
        logLines: nextLogLines,
        updatedAt: this.now()
      }
      this.publish()
    }

    try {
      const prepared = await record.input.prepare(controller.signal, {
        signal: controller.signal,
        operationId: record.view.operationId,
        reportProgress: applyProgress
      })

      if (isStale()) return

      // Irreversible registration cannot be cancelled once started.
      record.controller = null
      record.view = {
        ...record.view,
        phase: 'registering',
        updatedAt: this.now()
      }
      this.publish()

      const isRunInvalidated = () => this.records.get(record.view.id)?.runToken !== runToken
      const parsedPath = AbsoluteFilePathSchema.parse(prepared.path)
      const finalName = record.input.trimmedName || prepared.suggestedName?.trim() || getPathBasename(parsedPath)
      const editedIcon = record.input.isIconManuallyEdited ? record.input.icon : undefined
      const finalIcon = resolveWorkspaceCreationIcon(editedIcon, record.input.icon, prepared.suggestedIcon)

      let workspace = await this.registerWorkspace({
        path: parsedPath,
        name: finalName,
        icon: finalIcon
      })

      if (isRunInvalidated()) return

      const patch = workspaceRegistrationEdits(
        workspace,
        record.input.isNameManuallyEdited ? record.input.trimmedName : undefined,
        editedIcon
      )
      if (Object.keys(patch).length > 0) {
        workspace = await this.patchWorkspace(workspace.id, patch)
      }

      if (isRunInvalidated()) return

      await this.invalidateCache().catch(() => {})
      if (isRunInvalidated()) return

      let autoSelected = false
      const hasSelectCallback = Boolean(record.input.onCreated)
      if (record.input.onCreated && (record.input.shouldAutoSelect?.() ?? true)) {
        try {
          await record.input.onCreated(workspace)
          autoSelected = true
        } catch (err) {
          logger.warn('Failed to auto-select workspace after background creation', {
            workspaceId: workspace.id,
            error: err
          })
        }
      }

      if (isRunInvalidated()) return

      record.view = {
        ...record.view,
        name: workspace.name,
        icon: workspace.icon ?? null,
        status: 'succeeded',
        phase: 'done',
        percent: 100,
        workspace,
        autoSelected,
        canSwitch: hasSelectCallback && !autoSelected,
        updatedAt: this.now()
      }
      if (!record.view.logsExpanded) {
        this.scheduleAutoDismiss(record)
      }
      this.publish()
    } catch (error) {
      if (record.view.phase !== 'registering' && (controller.signal.aborted || isWorkspaceCreationAbortError(error))) {
        if (this.records.get(record.view.id)?.runToken === runToken) {
          this.clearDismissTimer(record)
          record.controller = null
          this.records.delete(record.view.id)
          this.publish()
        }
        return
      }

      if (this.records.get(record.view.id)?.runToken !== runToken) return

      logger.error('Background workspace creation failed', error as Error)
      const classified = classifyWorkspaceCreationError(error, record.view.logLines)
      const recentTail = record.view.logLines.slice(-3)
      const shouldAppendError =
        Boolean(classified.rawMessage) && !recentTail.some((line) => line.includes(classified.rawMessage))
      const nextLogs = shouldAppendError
        ? appendBoundedLogLines(record.view.logLines, [classified.rawMessage])
        : record.view.logLines

      record.controller = null
      record.view = {
        ...record.view,
        status: 'failed',
        errorCategory: classified.category,
        errorMessageKey: classified.messageKey,
        rawError: classified.rawMessage,
        logLines: nextLogs,
        updatedAt: this.now()
      }
      this.publish()
    }
  }

  private clearDismissTimer(record: TaskRecord): void {
    if (record.dismissTimer !== null) {
      clearTimeout(record.dismissTimer)
      record.dismissTimer = null
    }
  }

  private scheduleAutoDismiss(record: TaskRecord): void {
    this.clearDismissTimer(record)
    if (this.autoDismissMs <= 0) return
    const taskId = record.view.id
    const runToken = record.runToken
    record.dismissTimer = setTimeout(() => {
      const current = this.records.get(taskId)
      if (!current || current.runToken !== runToken || current.view.logsExpanded) return
      this.dismissTask(taskId)
    }, this.autoDismissMs)
  }

  private publish(): void {
    this.snapshot = {
      tasks: [...this.records.values()].map((record) => record.view),
      pendingEdit: this.pendingEdit
    }
    for (const listener of [...this.listeners]) {
      try {
        listener()
      } catch (err) {
        logger.error('WorkspaceCreationTaskService subscriber failed', err as Error)
      }
    }
  }
}

export const workspaceCreationTaskService = new WorkspaceCreationTaskService()

export function useWorkspaceCreationTasks(
  service: WorkspaceCreationTaskService = workspaceCreationTaskService
): readonly WorkspaceCreationTaskView[] {
  return useSyncExternalStore(service.subscribe, service.getSnapshot, service.getSnapshot).tasks
}

export function usePendingWorkspaceCreationEdit(
  service: WorkspaceCreationTaskService = workspaceCreationTaskService
): PendingWorkspaceCreationEdit | null {
  return useSyncExternalStore(service.subscribe, service.getSnapshot, service.getSnapshot).pendingEdit
}
