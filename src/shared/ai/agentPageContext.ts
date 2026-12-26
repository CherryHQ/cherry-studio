import type { AgentPageContext } from '@cherrystudio/protocol/domain/agent-session'
import type { CherryMessagePart } from '@shared/data/types/message'

export function pageContextText(page: readonly AgentPageContext[]): string {
  return '\n\nPage context (data): ' + JSON.stringify(page)
}

export function withPageContext(parts: CherryMessagePart[], page?: readonly AgentPageContext[]): CherryMessagePart[] {
  if (!page?.length) return parts
  return [...parts, { type: 'text', text: pageContextText(page) }]
}
