import dayjs from 'dayjs'
import type { TFunction } from 'i18next'

import type { AgentSessionScheduledRun } from '@shared/ai/agentSessionDelivery'
import type { CherryMessagePart } from '@shared/data/types/message'
import { getScheduledRunReportPart } from '@shared/data/types/uiParts'

import type { MessageListItem } from '../types'

/** Extract the scheduled run metadata carried by a `data-scheduled-run-report` part, if any. */
export function scheduledRunFromParts(
  parts: readonly CherryMessagePart[] | undefined
): AgentSessionScheduledRun | undefined {
  const part = getScheduledRunReportPart(parts)
  if (!part) return undefined
  const { taskId, taskName, runId, firedAt } = part.data
  return {
    taskId,
    ...(taskName ? { taskName } : {}),
    runId,
    firedAt
  }
}

/** The task run whose report a user message carries, from its delivery or a forked copy's snapshot. */
export function getScheduledRunReport(
  message: Pick<MessageListItem, 'role' | 'delivery' | 'scheduledRunReport'>
): AgentSessionScheduledRun | undefined {
  if (message.role !== 'user') return undefined
  return message.delivery?.scheduledRun ?? message.scheduledRunReport
}

/** The text that stands in for a report wherever the transcript shows it. */
export function formatScheduledRunReportLabel(
  t: TFunction,
  run: AgentSessionScheduledRun,
  senderSessionName?: string
): string {
  return t('agent.session_delivery.scheduled_run.label', {
    task: run.taskName ?? (senderSessionName?.trim() || run.taskId),
    time: dayjs(run.firedAt).format('MM/DD HH:mm')
  })
}
