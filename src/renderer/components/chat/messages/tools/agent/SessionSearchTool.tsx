import { MessagesSquare, Search } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { OverflowTitle } from '@renderer/components/OverflowTitle'
import { SESSION_SEARCH_TOOL_NAME } from '@shared/ai/agentSessionDelivery'
import { isPlainRecord, nonEmptyString } from '@shared/utils/type'

import type { ResolvedAgentToolPresentation, ToolInput, ToolOutput } from '../shared/agentToolTypes'
import type { ToolStatus } from '../shared/GenericTools'
import { extractToolErrorText } from '../toolError'
import { SessionTargetLink } from './SessionTargetLink'
import { parseSessionSearchResult, type SessionSearchResultSession } from './sessionToolResult'

interface SessionSearchProps {
  input?: ToolInput | Record<string, unknown>
  output?: ToolOutput
  hasError?: boolean
  isStreaming?: boolean
  status?: ToolStatus
}

function getSearchQuery(input: SessionSearchProps['input']): string | undefined {
  if (!isPlainRecord(input)) return undefined
  return nonEmptyString((input as Record<string, unknown>).query)
}

function SessionSearchHeader({ query }: { query?: string }) {
  const { t } = useTranslation()
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <Search aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="shrink-0">{t('agent.tools.builtin.session_search.label')}</span>
      {query && (
        <OverflowTitle title={query}>
          <span className="block truncate font-normal text-foreground-tertiary">{query}</span>
        </OverflowTitle>
      )}
    </span>
  )
}

function SessionSearchBody({ sessions }: { sessions: SessionSearchResultSession[] }) {
  const { t } = useTranslation()
  return (
    <div className="flex w-full flex-col gap-1">
      {sessions.map((session) => {
        const targetLabel = [session.agentName?.trim(), session.sessionName.trim()].filter(Boolean).join(' / ')
        return (
          <div key={session.sessionId} className="flex min-h-8 w-full min-w-0 items-center gap-1.5">
            <MessagesSquare aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            <div className="flex min-w-0 flex-1 items-baseline gap-2">
              <span className="shrink-0 text-muted-foreground text-[13px]">
                {t('message.tools.sessionSearch.found')}
              </span>
              <SessionTargetLink label={targetLabel} sessionId={session.sessionId} />
            </div>
          </div>
        )
      })}
    </div>
  )
}

export function SessionSearchTool({
  input,
  output,
  hasError = false,
  status
}: SessionSearchProps): ResolvedAgentToolPresentation {
  const query = getSearchQuery(input)
  const sessions = parseSessionSearchResult(output)
  const errorText = hasError || status === 'error' ? extractToolErrorText(output) : undefined
  return {
    key: SESSION_SEARCH_TOOL_NAME,
    header: <SessionSearchHeader query={query} />,
    renderBody:
      sessions.length > 0
        ? () => <SessionSearchBody sessions={sessions} />
        : errorText
          ? () => <div className="text-xs text-error">{errorText}</div>
          : undefined,
    bodyClassName: 'max-h-[28rem] pl-5 py-1'
  }
}
