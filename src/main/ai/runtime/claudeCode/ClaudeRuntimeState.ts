import type { ClaudeControl, ClaudeResultFailure, ClaudeTaskFact } from '@cherrystudio/agent-runtime-claude-code'
import { PROXY_413_ERROR_MESSAGE, stripClaudeCodeRejectionPrefix } from '@shared/ai/providerError'
import type { AgentTaskEventPartData } from '@shared/data/types/uiParts'

import type { AgentRuntimeEvent } from '../types'
import { claudeMessageStats } from './usage'

export type ClaudeEdeDiagnosticKind = 'empty_response' | 'execution_error'

const EDE_DIAGNOSTIC_MARKER = /\[ede_diagnostic\]/i
const EDE_EMPTY_ASSISTANT_RESULT_TYPE = /\bresult_type=assistant\b/i
const EDE_EMPTY_LAST_CONTENT = /\blast_content_type=none\b/i
const EMPTY_MODEL_RESPONSE_MESSAGE = 'The assistant completed the turn without producing a response.'
const CLAUDE_CODE_EXECUTION_FAILED_MESSAGE = 'Claude Code could not complete this turn.'

function normalizeGatewayProxy413Failure(failure: ClaudeResultFailure): ClaudeResultFailure {
  if (failure.statusCode !== 400) return failure
  const message = stripClaudeCodeRejectionPrefix(failure.message)
  const errors = failure.errors.map(stripClaudeCodeRejectionPrefix)
  if (message === PROXY_413_ERROR_MESSAGE || errors.includes(PROXY_413_ERROR_MESSAGE)) {
    return { ...failure, message, errors, statusCode: undefined }
  }
  return failure
}

function normalizeEdeDiagnosticFailure(failure: ClaudeResultFailure): {
  failure: ClaudeResultFailure
  i18nKey?: string
  detailI18nKey?: string
  edeDiagnosticKind?: ClaudeEdeDiagnosticKind
  rawDiagnostic?: string
} {
  const errorDiagnostics = failure.errors.filter((entry) => EDE_DIAGNOSTIC_MARKER.test(entry))
  const diagnostics = [
    ...new Set(
      errorDiagnostics.length > 0
        ? errorDiagnostics
        : EDE_DIAGNOSTIC_MARKER.test(failure.message)
          ? [failure.message]
          : []
    )
  ]
  if (diagnostics.length === 0) return { failure }

  const isEmptyResponse = diagnostics.some(
    (entry) => EDE_EMPTY_ASSISTANT_RESULT_TYPE.test(entry) && EDE_EMPTY_LAST_CONTENT.test(entry)
  )
  const edeDiagnosticKind: ClaudeEdeDiagnosticKind = isEmptyResponse ? 'empty_response' : 'execution_error'
  const message = isEmptyResponse ? EMPTY_MODEL_RESPONSE_MESSAGE : CLAUDE_CODE_EXECUTION_FAILED_MESSAGE
  const i18nKey = isEmptyResponse ? 'turn.no_content' : 'claude_code_execution_failed'
  const detailI18nKey = isEmptyResponse ? 'turn.no_content_detail' : 'claude_code_execution_failed_detail'
  const sanitizedErrors = failure.errors.filter((entry) => !EDE_DIAGNOSTIC_MARKER.test(entry))

  return {
    failure: { ...failure, message, errors: sanitizedErrors },
    i18nKey,
    detailI18nKey,
    edeDiagnosticKind,
    rawDiagnostic: diagnostics.join('; ')
  }
}

export class ClaudeCodeResultError extends Error {
  readonly exitCode = 1
  readonly startupReason: ClaudeResultFailure['startupReason']
  readonly unchecked: ClaudeResultFailure['unchecked']
  readonly subtype: ClaudeResultFailure['subtype']
  readonly errors: readonly string[]
  readonly terminalReason: ClaudeResultFailure['terminalReason']
  readonly statusCode: ClaudeResultFailure['statusCode']
  readonly i18nKey?: string
  readonly detailI18nKey?: string
  readonly edeDiagnosticKind?: ClaudeEdeDiagnosticKind
  readonly rawDiagnostic?: string

  constructor(failure: ClaudeResultFailure) {
    const normalized = normalizeEdeDiagnosticFailure(normalizeGatewayProxy413Failure(failure))
    super(normalized.failure.message)
    this.name = 'ClaudeCodeResultError'
    this.startupReason = failure.startupReason
    this.unchecked = failure.unchecked
    this.subtype = failure.subtype
    this.errors = normalized.failure.errors
    this.terminalReason = failure.terminalReason
    this.statusCode = normalized.failure.statusCode
    if (normalized.i18nKey) this.i18nKey = normalized.i18nKey
    if (normalized.detailI18nKey) this.detailI18nKey = normalized.detailI18nKey
    if (normalized.edeDiagnosticKind) this.edeDiagnosticKind = normalized.edeDiagnosticKind
    if (normalized.rawDiagnostic) this.rawDiagnostic = normalized.rawDiagnostic
  }
}

export function toAgentRuntimeEvent(control: ClaudeControl): AgentRuntimeEvent | undefined {
  switch (control.type) {
    case 'result':
      if (!control.usage) return undefined
      return {
        type: 'message-metadata',
        messageMetadata: { stats: claudeMessageStats(control.usage, control.reasoningTokens) }
      }
    case 'autonomous-turn-state':
      return control.state === 'started'
        ? { ...control, origin: { kind: 'background-work' } }
        : { type: 'autonomous-turn-state', state: 'finished' }
    case 'compaction-complete':
      return {
        type: 'compaction-complete',
        ...(control.anchor && {
          anchor: {
            status: 'done',
            phase: 'agent-session',
            trigger: control.anchor.trigger,
            completedAt: control.anchor.completedAt,
            preTokens: control.anchor.pre_tokens,
            postTokens: control.anchor.post_tokens,
            durationMs: control.anchor.duration_ms,
            ...(control.anchor.summary && { summary: control.anchor.summary })
          }
        })
      }
    case 'background-tasks':
      return {
        type: 'background-tasks',
        tasks: control.tasks.map((task) => ({
          id: task.task_id,
          type: task.task_type,
          description: task.description,
          ...(task.toolCallId && { toolCallId: task.toolCallId })
        }))
      }
    case 'background-task-event':
      return { type: 'background-task-event', data: taskEventData(control.data) }
    case 'api-retry':
      return {
        type: 'api-retry',
        retry: {
          attempt: control.retry.attempt,
          maxRetries: control.retry.max_retries,
          retryDelayMs: control.retry.retry_delay_ms,
          errorStatus: control.retry.error_status,
          errorCategory: 'error' in control.retry ? control.retry.error : control.retry.error_category,
          ...(control.subagentType && { subagentType: control.subagentType })
        }
      }
    case 'supported-commands':
    case 'background-work-state':
    case 'background-results':
    case 'compaction-start':
    case 'compaction-error':
    case 'response-start':
      return control
    case 'input-boundary':
    case 'session':
    case 'diagnostic':
      return undefined
  }
  control satisfies never
}

function taskEventData({ message, status }: ClaudeTaskFact): AgentTaskEventPartData {
  const base = {
    taskId: message.task_id,
    toolUseId: 'tool_use_id' in message ? message.tool_use_id : undefined,
    status
  }
  switch (message.subtype) {
    case 'task_started':
      return {
        ...base,
        event: 'started',
        title: message.description,
        activeText: message.description,
        description: message.description,
        subagentType: message.subagent_type,
        taskType: message.task_type,
        workflowName: message.workflow_name,
        prompt: message.prompt,
        skipTranscript: message.skip_transcript === true
      }
    case 'task_progress':
      return {
        ...base,
        event: 'progress',
        title: message.summary ?? message.description,
        activeText: message.description,
        description: message.description,
        summary: message.summary,
        subagentType: message.subagent_type,
        lastToolName: message.last_tool_name,
        usage: taskUsage(message.usage)
      }
    case 'task_updated':
      return {
        ...base,
        event: 'updated',
        title: message.patch.description,
        activeText: status === 'in_progress' ? message.patch.description : undefined,
        description: message.patch.description,
        error: message.patch.error,
        isBackgrounded: message.patch.is_backgrounded
      }
    case 'task_notification':
      return {
        ...base,
        event: 'notification',
        summary: message.summary,
        outputFile: message.output_file,
        skipTranscript: message.skip_transcript === true,
        usage: taskUsage(message.usage)
      }
  }
}

function taskUsage(
  value: Extract<ClaudeTaskFact['message'], { subtype: 'task_progress' | 'task_notification' }>['usage']
): AgentTaskEventPartData['usage'] {
  if (!value) return undefined
  return { totalTokens: value.total_tokens, toolUses: value.tool_uses, durationMs: value.duration_ms }
}
