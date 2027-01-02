import type { ClaudeControl, ClaudeResultFailure, ClaudeTaskFact } from '@cherrystudio/agent-runtime-claude-code'
import { PROXY_413_ERROR_MESSAGE, stripClaudeCodeRejectionPrefix } from '@shared/ai/providerError'
import type { AgentTaskEventPartData } from '@shared/data/types/uiParts'
import type { ErrorCategory } from '@shared/utils/errorCategory'

import type { AgentRuntimeEvent } from '../types'
import { type ClaudeRefusalAttribution, formatClaudeRefusalMessage } from './refusalPresentation'
import { claudeMessageStats } from './usage'

export interface ClaudeCodeResultErrorOptions {
  readonly refusalAttribution?: ClaudeRefusalAttribution
  readonly refusalOriginalModel?: string
}

function normalizeGatewayProxy413Failure(failure: ClaudeResultFailure): ClaudeResultFailure {
  if (failure.statusCode !== 400) return failure
  const message = stripClaudeCodeRejectionPrefix(failure.message)
  const errors = failure.errors.map(stripClaudeCodeRejectionPrefix)
  if (message === PROXY_413_ERROR_MESSAGE || errors.includes(PROXY_413_ERROR_MESSAGE)) {
    return { ...failure, message, errors, statusCode: undefined }
  }
  return failure
}

export class ClaudeCodeResultError extends Error {
  readonly exitCode = 1
  readonly startupReason: ClaudeResultFailure['startupReason']
  readonly unchecked: ClaudeResultFailure['unchecked']
  readonly subtype: ClaudeResultFailure['subtype']
  readonly errors: readonly string[]
  readonly terminalReason: ClaudeResultFailure['terminalReason']
  readonly statusCode: ClaudeResultFailure['statusCode']
  readonly finishReason?: string
  readonly providerErrorCategory?: ErrorCategory

  constructor(failure: ClaudeResultFailure, options?: ClaudeCodeResultErrorOptions) {
    const normalized = normalizeGatewayProxy413Failure(failure)
    const confirmedRefusal = normalized.stopReason === 'refusal' || options?.refusalOriginalModel !== undefined
    const formatted =
      !confirmedRefusal && normalized.statusCode != null
        ? { text: normalized.message, isRefusal: false, rewritten: false }
        : formatClaudeRefusalMessage({
            text: normalized.message,
            attribution: options?.refusalAttribution,
            originalModel: options?.refusalOriginalModel,
            confirmedRefusal
          })
    super(formatted.text)
    this.name = 'ClaudeCodeResultError'
    this.startupReason = failure.startupReason
    this.unchecked = failure.unchecked
    this.subtype = failure.subtype
    this.errors = formatted.isRefusal
      ? normalized.errors.map(
          (entry) =>
            formatClaudeRefusalMessage({
              text: entry,
              attribution: options?.refusalAttribution,
              originalModel: options?.refusalOriginalModel,
              confirmedRefusal: true
            }).text
        )
      : normalized.errors
    this.terminalReason = failure.terminalReason
    this.statusCode = normalized.statusCode
    if (formatted.isRefusal) {
      this.finishReason = 'refusal'
      this.providerErrorCategory = 'content'
    }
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
    ...(message.run_id ? { runId: message.run_id } : {}),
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
