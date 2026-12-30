import type {
  SDKMessage,
  SDKSystemMessage,
  SDKStartupFailureReason,
  SDKPermissionDenial,
  SDKResultMessage,
  SDKAPIRetryMessage,
  SDKBackgroundTasksChangedMessage,
  SDKCompactBoundaryMessage,
  SDKSessionStateChangedMessage,
  SDKStatusMessage,
  SDKTaskNotificationMessage,
  SDKTaskProgressMessage,
  SDKTaskStartedMessage,
  SDKTaskUpdatedMessage,
  SDKToolProgressMessage,
  SlashCommand
} from '@anthropic-ai/claude-agent-sdk'

import type { OperationResult, RuntimeCommand } from '@cherrystudio/agent-runtime'

import { claudeCommandCatalog } from './commands'
import { isSyntheticClaudeModel } from './synthetic'

const builtinMessageCommands = new Set(['init', 'pr-comments', 'review', 'security-review', 'team-onboarding'])
const idleRequiredBuiltins = new Set<string>(
  claudeCommandCatalog.builtinCommands
    .filter((command) => 'requiresIdle' in command && command.requiresIdle)
    .map(({ name }) => name)
)

/** Annotates builtin idle/message commands, marks skills once loaded, and drops shadowed duplicates. */
export function normalizeClaudeCommands(
  commands: readonly SlashCommand[],
  skills?: ReadonlySet<string>
): RuntimeCommand[] {
  const builtins = new Set(commands.filter(({ builtin }) => builtin).map(({ name }) => name))
  return commands.flatMap((command) => {
    if (command.builtin) {
      return [
        {
          ...command,
          ...(idleRequiredBuiltins.has(command.name) && { requiresIdle: true as const }),
          ...(builtinMessageCommands.has(command.name) && { submitAsMessage: true as const })
        }
      ]
    }
    if (builtins.has(command.name)) return []
    if (!skills) return [command]
    return [
      skills.has(command.name) ? { ...command, skill: true as const } : { ...command, submitAsMessage: true as const }
    ]
  })
}

export interface ClaudeTaskFact {
  message: SdkTaskSystemMessage
  status?: 'pending' | 'in_progress' | 'completed' | 'stopped' | 'error'
}

export interface ClaudeResultFailure {
  readonly message: string
  readonly subtype: SDKResultMessage['subtype']
  readonly errors: readonly string[]
  readonly startupReason?: SDKStartupFailureReason
  readonly unchecked?: SDKPermissionDenial['auto_mode_unchecked']
  readonly terminalReason?: SDKResultMessage['terminal_reason']
  readonly stopReason?: SDKResultMessage['stop_reason']
  readonly statusCode?: number | null
}

type BackgroundTask = SDKBackgroundTasksChangedMessage['tasks'][number] & { toolCallId?: string }
export type ClaudeControl =
  | { type: 'session'; sessionId: string; permissionMode?: SDKSystemMessage['permissionMode'] }
  | { type: 'response-start'; responseId: string; messageUuid?: string }
  | { type: 'input-boundary'; inputIds: readonly string[] }
  | {
      type: 'result'
      sessionId: string
      messageUuid?: string
      terminal: boolean
      stopReason?: SDKResultMessage['stop_reason']
      permissionDenied?: true
      usage?: SDKResultMessage['usage']
      reasoningTokens?: number
      failure?: ClaudeResultFailure
    }
  | { type: 'autonomous-turn-state'; state: 'started' | 'finished'; sourceToolCallIds?: readonly string[] }
  | { type: 'background-work-state'; active: boolean }
  | { type: 'background-results'; result: OperationResult<readonly string[]> }
  | { type: 'background-tasks'; tasks: BackgroundTask[] }
  | { type: 'background-task-event'; data: ClaudeTaskFact }
  | { type: 'compaction-start' }
  | {
      type: 'compaction-complete'
      anchor?: SDKCompactBoundaryMessage['compact_metadata'] & { completedAt: string; summary?: string }
    }
  | { type: 'compaction-error'; error: string }
  | {
      type: 'api-retry'
      retry: SDKAPIRetryMessage | NonNullable<SDKToolProgressMessage['subagent_retry']>
      subagentType?: SDKToolProgressMessage['subagent_type']
    }
  | {
      type: 'supported-commands'
      commands: RuntimeCommand[]
    }
  | { type: 'diagnostic'; message: string; detail?: unknown }

type SdkTaskSystemMessage =
  | SDKTaskNotificationMessage
  | SDKTaskProgressMessage
  | SDKTaskStartedMessage
  | SDKTaskUpdatedMessage
type SdkTaskStatus = SDKTaskNotificationMessage['status'] | SDKTaskUpdatedMessage['patch']['status'] | undefined
function resultFailure(message: SDKResultMessage): ClaudeResultFailure | undefined {
  const apiErrorStatus = message.subtype === 'success' ? message.api_error_status : undefined
  const isErrorResult =
    message.subtype !== 'success' ||
    message.is_error ||
    message.terminal_reason === 'api_error' ||
    apiErrorStatus != null
  if (!isErrorResult) return undefined

  const startupReason = message.subtype !== 'success' ? message.startup_failure_reason : undefined
  const unchecked =
    message.subtype === 'success' &&
    apiErrorStatus == null &&
    (!message.terminal_reason || message.terminal_reason === 'completed')
      ? message.permission_denials?.find((entry) => entry.auto_mode_unchecked)?.auto_mode_unchecked
      : undefined
  let errors: string[]
  if (message.subtype !== 'success') {
    if (startupReason === 'config_file_invalid') {
      const config = message.invalid_config_file
      const backup = config?.backup_path ? 'available' : config?.backup_searched ? 'not found' : 'unknown'
      errors = [`Claude Code configuration is invalid (backup: ${backup})`]
    } else errors = message.errors
  } else if (unchecked) {
    errors = [`Claude Code auto mode could not check a tool call (${unchecked})`]
  } else errors = message.result ? [message.result] : []
  const errorMessage = errors.join('; ') || `Claude Code error: ${message.terminal_reason ?? message.subtype}`
  return {
    message: errorMessage,
    subtype: message.subtype,
    errors,
    terminalReason: message.terminal_reason,
    ...(message.stop_reason ? { stopReason: message.stop_reason } : {}),
    startupReason,
    unchecked,
    statusCode: apiErrorStatus
  }
}

function extractResultInputUuids(message: SDKResultMessage): readonly string[] {
  const uuids = new Set<string>()
  if ('user_message_uuids' in message && Array.isArray(message.user_message_uuids)) {
    for (const uuid of message.user_message_uuids) {
      if (typeof uuid === 'string' && uuid.length > 0) uuids.add(uuid)
    }
  }
  if ('user_message_uuid' in message && typeof message.user_message_uuid === 'string' && message.user_message_uuid) {
    uuids.add(message.user_message_uuid)
  }
  return [...uuids]
}

function mapTaskStatus(status: SdkTaskStatus): ClaudeTaskFact['status'] | undefined {
  switch (status) {
    case 'pending':
      return 'pending'
    case 'running':
    case 'paused':
      return 'in_progress'
    case 'completed':
      return 'completed'
    case 'stopped':
      return 'stopped'
    case 'failed':
    case 'killed':
      return 'error'
    default:
      return undefined
  }
}

export class ClaudeControlState {
  isTurnActive = false
  sawAbortedMessage = false
  private autonomousTurn = false
  private backgroundWorkReleasePending = false
  private backgroundTasks: BackgroundTask[] = []
  private readonly backgroundTaskToolCallIds = new Map<string, string>()
  private readonly pendingResults = new Map<
    string,
    { toolCallId?: string; notified: boolean; answered: boolean; awaitingWake: boolean; hasParent: boolean }
  >()
  private readonly notificationRuns = new Set<string>()
  private readonly activeInputUuids = new Set<string>()
  private sawTopLevelOutput = false
  private reasoningTokens?: number
  private readonly taskTools = new Map<string, string>()
  private messageUuid?: string

  constructor(
    private readonly emit: (event: ClaudeControl) => void,
    private readonly readSkills?: () => ReadonlySet<string> | undefined
  ) {}

  get snapshot() {
    return {
      active: this.isTurnActive,
      aborted: this.sawAbortedMessage,
      backgroundTasks: this.readBackgroundTasks(),
      backgroundWorkActive: this.backgroundTasks.length > 0 || this.backgroundWorkReleasePending,
      backgroundResults: this.resultSources()
    }
  }

  beginTurn(inputUuids?: readonly string[], options?: { preserveActiveInputs?: boolean }): void {
    const keepActiveInputs = options?.preserveActiveInputs === true && this.isTurnActive && !this.autonomousTurn
    this.isTurnActive = true
    this.sawAbortedMessage = false
    this.autonomousTurn = false
    this.reasoningTokens = undefined
    this.messageUuid = undefined
    this.notificationRuns.clear()
    this.sawTopLevelOutput = false
    if (!keepActiveInputs) this.activeInputUuids.clear()
    if (inputUuids) for (const uuid of inputUuids) this.activeInputUuids.add(uuid)
  }

  startForegroundInput(uuid: string): void {
    if (this.isTurnActive && !this.autonomousTurn) {
      this.activeInputUuids.add(uuid)
      return
    }
    this.beginTurn([uuid])
  }

  private beginAutonomousTurn(runIds: readonly string[]): void {
    this.beginTurn()
    this.autonomousTurn = true
    for (const id of runIds) this.notificationRuns.add(id)
    const sources = [...this.notificationRuns].flatMap((id) => this.pendingResults.get(id)?.toolCallId ?? [])
    this.emit({
      type: 'autonomous-turn-state',
      state: 'started',
      ...(sources.length && { sourceToolCallIds: sources })
    })
  }

  private finishTurn(failed: boolean): void {
    if (!this.isTurnActive) return
    this.isTurnActive = false
    this.activeInputUuids.clear()
    this.sawTopLevelOutput = false
    for (const [id, pending] of this.pendingResults) {
      if (this.notificationRuns.has(id)) {
        pending.answered = true
        pending.awaitingWake = false
      } else if (!failed && pending.notified && (!this.autonomousTurn || pending.hasParent)) {
        pending.awaitingWake = false
      }
    }
    if (this.autonomousTurn) {
      this.autonomousTurn = false
      this.emit({ type: 'autonomous-turn-state', state: 'finished' })
    }
  }

  flushPendingResults(): void {
    this.publishBackgroundResults('if-unknown')
  }

  accept(message: SDKMessage, compactionSummary?: string): boolean {
    if (message.type === 'assistant' && isSyntheticClaudeModel(message.message.model)) {
      this.sawAbortedMessage ||= message.aborted === true
      return true
    }
    if (
      message.type === 'stream_event' &&
      message.event.type === 'message_start' &&
      isSyntheticClaudeModel(message.event.message.model)
    )
      return true
    if ('parent_tool_use_id' in message && message.parent_tool_use_id != null) {
      if (message.type === 'assistant')
        this.emit({ type: 'response-start', responseId: message.message.id, messageUuid: message.uuid })
      return true
    }
    if (message.type === 'result') {
      const failure = resultFailure(message)
      const isModelLessEmptySuccess =
        !failure &&
        message.subtype === 'success' &&
        !message.is_error &&
        message.num_turns === 0 &&
        message.result === '' &&
        message.structured_output === undefined
      if (message.origin?.kind === 'task-notification' && !this.autonomousTurn) {
        if (this.isTurnActive || !failure || message.origin.subkind) return false
        const runId = message.origin.runId
        if (runId !== undefined) {
          const pending = this.pendingResults.get(runId)
          if (!pending || pending.answered) return false
          this.beginAutonomousTurn([runId])
        } else {
          const notified = [...this.pendingResults].filter(([, pending]) => pending.notified && !pending.answered)
          if (notified.length === 0) return false
          if (notified.length === 1) this.beginAutonomousTurn([notified[0][0]])
        }
      }
      // Coalesced background completions emit empty num_turns: 0 results before the shared reply finishes.
      if (
        this.autonomousTurn &&
        message.origin?.kind === 'task-notification' &&
        isModelLessEmptySuccess &&
        !this.sawTopLevelOutput
      ) {
        if (message.origin.runId) this.notificationRuns.add(message.origin.runId)
        this.emit({
          type: 'diagnostic',
          message: 'Claude Code ignored coalesced empty task-notification result',
          detail: {
            resultUuid: message.uuid,
            runId: message.origin.runId,
            numTurns: message.num_turns,
            durationMs: message.duration_ms
          }
        })
        return false
      }
      // Reject stale or unattributed empty results so they cannot prematurely close an active foreground turn.
      if (this.isTurnActive && !this.autonomousTurn && !failure?.startupReason) {
        const resultUuids = extractResultInputUuids(message)
        if (resultUuids.length > 0 && this.activeInputUuids.size > 0) {
          if (!resultUuids.some((uuid) => this.activeInputUuids.has(uuid))) {
            this.emit({
              type: 'diagnostic',
              message: 'Claude Code ignored result for a different turn input',
              detail: {
                resultUuid: message.uuid,
                userMessageUuids: resultUuids,
                activeInputUuids: [...this.activeInputUuids],
                origin: message.origin?.kind,
                numTurns: message.num_turns,
                durationMs: message.duration_ms,
                terminalReason: message.terminal_reason
              }
            })
            return false
          }
        } else if (
          resultUuids.length === 0 &&
          isModelLessEmptySuccess &&
          !this.sawTopLevelOutput &&
          !('local_command' in message && message.local_command)
        ) {
          this.emit({
            type: 'diagnostic',
            message: 'Claude Code ignored unattributed zero-output result during active turn',
            detail: {
              resultUuid: message.uuid,
              origin: message.origin?.kind,
              numTurns: message.num_turns,
              durationMs: message.duration_ms,
              terminalReason: message.terminal_reason
            }
          })
          return false
        }
      }
      this.publishBackgroundResults('if-unknown')
      if (!failure?.startupReason) this.emit({ type: 'session', sessionId: message.session_id })
      this.emit({
        type: 'result',
        sessionId: message.session_id,
        messageUuid: this.isTurnActive ? this.messageUuid : undefined,
        terminal: this.isTurnActive,
        ...(message.stop_reason && { stopReason: message.stop_reason }),
        ...(message.permission_denials?.length && { permissionDenied: true as const }),
        usage: message.usage,
        reasoningTokens: this.isTurnActive ? this.reasoningTokens : undefined,
        failure
      })
      this.finishTurn(!!failure)
      return true
    }
    if (
      !this.isTurnActive &&
      (message.type === 'assistant' || message.type === 'stream_event' || message.type === 'user')
    ) {
      const run =
        message.type === 'user' && message.origin?.kind === 'task-notification' ? message.origin.runId : undefined
      this.beginAutonomousTurn(
        [...this.pendingResults].flatMap(([id, pending]) =>
          (run ? run === id : pending.notified && !pending.answered) ? [id] : []
        )
      )
    }
    if (message.type === 'user' && message.origin?.kind === 'task-notification' && message.origin.runId)
      this.notificationRuns.add(message.origin.runId)

    if (message.type === 'stream_event') {
      if (
        message.event.type === 'message_start' ||
        message.event.type === 'content_block_start' ||
        message.event.type === 'content_block_delta'
      )
        this.sawTopLevelOutput = true
      if (message.event.type === 'message_start')
        this.emit({ type: 'response-start', responseId: message.event.message.id })
    }
    if (message.type === 'assistant') {
      this.sawTopLevelOutput = true
      this.messageUuid = message.uuid
      this.emit({ type: 'response-start', responseId: message.message.id, messageUuid: message.uuid })
      this.sawAbortedMessage ||= message.aborted === true
      for (const block of message.message.content)
        if (block.type === 'tool_use' && ['Task', 'Agent', 'Workflow', 'Bash'].includes(block.name))
          this.taskTools.set(block.id, block.name)
    }
    if (message.type === 'user' && Array.isArray(message.message.content)) {
      const results = message.message.content.filter((block) => block.type === 'tool_result')
      for (const block of results) {
        if (block.is_error) continue
        const name = this.taskTools.get(block.tool_use_id)
        if (!name || name === 'Bash') continue
        const receipt = taskReceipt(block.content) ?? (results.length === 1 ? message.tool_use_result : undefined)
        if (typeof receipt !== 'object' || receipt === null || Array.isArray(receipt)) continue
        const { status, taskType, taskId, agentId, runId } = receipt as Record<string, unknown>
        if (status !== 'async_launched' && status !== 'remote_launched') continue
        if (name === 'Workflow') {
          if (taskType === 'local_workflow' && typeof taskId === 'string')
            this.registerBackgroundTaskToolCallId(
              taskId,
              block.tool_use_id,
              typeof runId === 'string' ? runId : undefined
            )
        } else if (name === 'Agent' || name === 'Task') {
          const id = status === 'async_launched' ? agentId : taskId
          if (typeof id === 'string') this.registerBackgroundTaskToolCallId(id, block.tool_use_id)
        }
      }
    }
    if (message.type === 'tool_progress') this.handleToolProgressMessage(message)
    if (message.type !== 'system') return true
    switch (message.subtype) {
      case 'plugin_install':
        if (message.status === 'failed')
          this.emit({
            type: 'diagnostic',
            message: 'Claude Code plugin installation failed',
            detail: { tag: message.subtype }
          })
        return true
      case 'informational':
        if (message.level === 'warning' || message.prevent_continuation)
          this.emit({
            type: 'diagnostic',
            message: 'Claude Code warning',
            detail: { tag: message.tag, level: message.level }
          })
        return true
      case 'session_writes_lost':
        this.emit({
          type: 'diagnostic',
          message: message.lost.includes('transcript')
            ? 'Claude Code session history may be incomplete'
            : 'Claude Code configuration changes were not saved',
          detail: {
            tag: message.subtype,
            code: message.error_code,
            lost: message.lost,
            sessionIds: message.transcript_session_ids
          }
        })
        return true
      case 'init': {
        this.emit({ type: 'session', sessionId: message.session_id, permissionMode: message.permissionMode })
        if (message.plugin_errors?.length)
          this.emit({
            type: 'diagnostic',
            message: 'Claude Code plugin load issues',
            detail: message.plugin_errors.map(({ type, managed_lock }) => ({ type, managed: !!managed_lock }))
          })
        const failed = message.mcp_servers.filter(
          (server) => server.status === 'failed' || server.status === 'needs-auth'
        )
        if (failed.length) this.emit({ type: 'diagnostic', message: 'MCP servers not connected', detail: failed })
        return true
      }
      case 'task_started':
      case 'task_progress':
      case 'task_updated':
      case 'task_notification':
        this.handleTaskSystemMessage(message)
        return true
      case 'status':
        this.handleStatusSystemMessage(message)
        return true
      case 'compact_boundary':
        this.handleCompactBoundarySystemMessage(message, compactionSummary)
        return true
      case 'session_state_changed':
        this.handleSessionStateChangedSystemMessage(message)
        return true
      case 'api_retry':
        this.handleApiRetrySystemMessage(message)
        return true
      case 'thinking_tokens':
        this.reasoningTokens = message.estimated_tokens
        return true
      case 'commands_changed':
        this.emit({
          type: 'supported-commands',
          commands: normalizeClaudeCommands(message.commands, this.readSkills?.())
        })
        return true
      case 'background_tasks_changed':
        this.backgroundTasks = message.tasks
        for (const task of message.tasks) {
          if (!['subagent', 'local_agent', 'local_workflow'].includes(task.task_type) || task.ambient) continue
          const id = task.run_id ?? task.task_id
          if (!this.pendingResults.has(id))
            this.pendingResults.set(id, {
              toolCallId: this.backgroundTaskToolCallIds.get(id),
              notified: false,
              answered: false,
              awaitingWake: false,
              hasParent: Boolean(task.parent_task_id)
            })
        }
        this.publishBackgroundTasks()
        this.publishBackgroundResults()
        this.backgroundWorkReleasePending = message.tasks.length === 0
        if (message.tasks.length) this.emit({ type: 'background-work-state', active: true })
    }
    return true
  }
  private readBackgroundTasks() {
    return this.backgroundTasks.map((task) => {
      const toolCallId = this.backgroundTaskToolCallIds.get(task.run_id ?? task.task_id)
      return toolCallId ? { ...task, toolCallId } : task
    })
  }

  private publishBackgroundTasks(): void {
    this.emit({
      type: 'background-tasks',
      tasks: this.readBackgroundTasks()
    })
  }

  private resultSources(): OperationResult<readonly string[]> {
    const pending = [...this.pendingResults.values()]
    if (pending.some((result) => !result.toolCallId))
      return {
        status: 'unknown',
        error: {
          operation: 'backgroundResults',
          code: 'missing-result-origin',
          message: 'A Claude background result has no native triggering call'
        }
      }
    return {
      status: 'confirmed',
      value: [...new Set(pending.flatMap((result) => (result.toolCallId ? [result.toolCallId] : [])))]
    }
  }

  private registerBackgroundTaskToolCallId(taskId: string, toolCallId: string, runId?: string): void {
    if (
      runId === undefined &&
      (this.backgroundTaskToolCallIds.has(taskId) ||
        this.backgroundTasks.some((task) => task.task_id === taskId && task.run_id))
    )
      return
    const id = runId ?? taskId
    const task = this.backgroundTasks.find(
      (entry) => (runId !== undefined && entry.run_id === runId) || (!entry.run_id && entry.task_id === taskId)
    )
    if (this.backgroundTaskToolCallIds.get(id) === toolCallId) return
    this.backgroundTaskToolCallIds.set(id, toolCallId)
    const pending = this.pendingResults.get(id)
    if (pending) {
      pending.toolCallId = toolCallId
      this.publishBackgroundResults()
    }
    if (task) this.publishBackgroundTasks()
  }

  private handleTaskSystemMessage(message: SdkTaskSystemMessage): void {
    const id = message.run_id ?? message.task_id
    const toolUseId = 'tool_use_id' in message ? message.tool_use_id : undefined
    if (
      toolUseId &&
      (this.taskTools.has(toolUseId) ||
        this.pendingResults.has(id) ||
        (message.subtype === 'task_started' &&
          ['subagent', 'local_agent', 'local_workflow'].includes(message.task_type ?? '')) ||
        ('subagent_type' in message && message.subagent_type))
    ) {
      this.registerBackgroundTaskToolCallId(message.task_id, toolUseId, message.run_id)
    }

    if (message.subtype === 'task_notification') {
      const pending = this.pendingResults.get(id)
      const toolCallId = this.backgroundTaskToolCallIds.get(id)
      if (pending) {
        if (!pending.notified && !this.isTurnActive && !message.ambient && !message.skip_transcript)
          pending.awaitingWake = true
        pending.notified = true
        if (!pending.toolCallId) this.publishBackgroundResults('if-unknown')
      } else if (
        toolCallId &&
        this.taskTools.get(toolCallId) === 'Bash' &&
        !message.ambient &&
        !message.skip_transcript
      ) {
        this.pendingResults.set(id, {
          toolCallId,
          notified: true,
          answered: false,
          awaitingWake: false,
          hasParent: false
        })
        this.publishBackgroundResults()
      }
    }
    const status =
      message.subtype === 'task_updated'
        ? mapTaskStatus(message.patch.status)
        : message.subtype === 'task_notification'
          ? mapTaskStatus(message.status)
          : 'in_progress'
    this.emit({ type: 'background-task-event', data: { message, status } })
  }

  private handleApiRetrySystemMessage(message: SDKAPIRetryMessage): void {
    if (!this.isTurnActive) return
    this.emit({ type: 'api-retry', retry: message })
  }

  private handleToolProgressMessage(message: SDKToolProgressMessage): void {
    const retry = message.subagent_retry
    if (!retry || !this.isTurnActive) return
    this.emit({
      type: 'api-retry',
      retry,
      ...(message.subagent_type ? { subagentType: message.subagent_type } : {})
    })
  }

  private handleStatusSystemMessage(message: SDKStatusMessage): void {
    if (message.status === 'compacting') {
      this.emit({ type: 'compaction-start' })
      return
    }
    if (message.compact_result === 'failed' || message.compact_error) {
      this.emit({ type: 'compaction-error', error: message.compact_error ?? 'Compaction failed' })
      return
    }
    if (message.compact_result === 'success') {
      this.emit({ type: 'compaction-complete' })
    }
  }

  private handleSessionStateChangedSystemMessage(message: SDKSessionStateChangedMessage): void {
    if (message.state !== 'idle') return
    const leaving = [...this.pendingResults].filter(
      ([id, pending]) => pending.notified && !this.backgroundTasks.some((task) => (task.run_id ?? task.task_id) === id)
    )
    const unanswered = leaving.flatMap(([id, pending]) => (pending.awaitingWake && !pending.answered ? [id] : []))
    if (unanswered.length) {
      this.beginAutonomousTurn(unanswered)
      const blocker = 'Claude Code ended idle without continuing after background task completion'
      this.emit({ type: 'session', sessionId: message.session_id })
      this.emit({
        type: 'result',
        sessionId: message.session_id,
        terminal: true,
        failure: { message: blocker, subtype: 'error_during_execution', errors: [blocker] }
      })
      this.finishTurn(true)
    }
    for (const [id] of leaving) this.pendingResults.delete(id)
    this.publishBackgroundResults('always')
    if (!this.backgroundWorkReleasePending || this.pendingResults.size > 0) return
    this.backgroundWorkReleasePending = false
    this.emit({ type: 'background-work-state', active: false })
  }

  private publishBackgroundResults(mode: 'defer-active' | 'always' | 'if-unknown' = 'defer-active'): void {
    const result = this.resultSources()
    if (result.status === 'confirmed') {
      if (mode === 'if-unknown') return
    } else if (
      mode === 'defer-active' &&
      [...this.pendingResults].every(
        ([id, pending]) =>
          pending.toolCallId ||
          (!pending.notified && this.backgroundTasks.some((task) => (task.run_id ?? task.task_id) === id))
      )
    ) {
      return
    }
    this.emit({ type: 'background-results', result })
  }

  private handleCompactBoundarySystemMessage(message: SDKCompactBoundaryMessage, summary?: string): void {
    this.emit({
      type: 'compaction-complete',
      anchor: { ...message.compact_metadata, completedAt: new Date().toISOString(), ...(summary && { summary }) }
    })
  }
}

function taskReceipt(content: unknown): Record<string, unknown> | undefined {
  const text =
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.map((block) => (block?.type === 'text' ? block.text : '')).join('\n')
        : undefined
  if (!text) return undefined
  try {
    const value = JSON.parse(text)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined
  } catch {
    return undefined
  }
}
