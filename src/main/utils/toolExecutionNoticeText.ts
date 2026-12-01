import { t } from '@main/i18n'
import type { CherryMessagePart } from '@shared/data/types/message'
import { readCherryMeta, TOOL_EXECUTION_NOTICE_NO_TOOL_EXECUTED } from '@shared/data/types/uiParts'

export function hasNoToolExecutedNotice(parts: readonly CherryMessagePart[] | undefined): boolean {
  return (
    parts?.some(
      (part) =>
        part.type === 'text' && readCherryMeta(part)?.toolExecutionNotice === TOOL_EXECUTION_NOTICE_NO_TOOL_EXECUTED
    ) ?? false
  )
}

export function getNoToolExecutedNoticeText(): string {
  return t('agent.session.tool_execution_notice.no_tool_executed')
}

export function prependNoToolExecutedNotice(text: string): string {
  const notice = getNoToolExecutedNoticeText()
  if (!text) return notice
  if (text.startsWith(notice)) return text
  return `${notice}\n\n${text}`
}

export function formatPartsTextWithToolExecutionNotice(parts: readonly CherryMessagePart[] | undefined): string {
  const text = parts?.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('') ?? ''
  return hasNoToolExecutedNotice(parts) ? prependNoToolExecutedNotice(text) : text
}
