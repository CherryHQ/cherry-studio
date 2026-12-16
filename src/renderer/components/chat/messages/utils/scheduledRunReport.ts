import dayjs from 'dayjs'
import type { TFunction } from 'i18next'

import type { AgentSessionScheduledRun } from '@shared/ai/agentSessionDelivery'

import type { MessageListItem } from '../types'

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
