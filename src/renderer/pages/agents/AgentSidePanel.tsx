import type { ResourceListRevealRequest } from '@renderer/components/chat/resourceList/base'
import { ConversationNavigationPane } from '@renderer/components/chat/shell/ConversationNavigationPane'
import type { AgentSessionsSource } from '@renderer/hooks/resourceViewSources'
import { useMinimalHome } from '@renderer/hooks/useMinimalMode'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { TopicTabPosition } from '@shared/data/preference/preferenceTypes'

import { MinimalAgentList } from './components/MinimalAgentList'
import { Sessions } from './components/sessions'
import type { CreateAgentSessionDefaults } from './types'
import type { useMinimalAgentSessionNavigation } from './useMinimalAgentSessionNavigation'

interface AgentSidePanelProps {
  activeSessionId: string | null
  dataEnabled?: boolean
  historyRecordsActive?: boolean
  manageAgentsActive?: boolean
  agentSessionsSource: AgentSessionsSource
  onActiveAgentDeleted?: (agentId: string) => void | Promise<void>
  onAddAgent?: () => void | Promise<void>
  onOpenHistoryRecords?: () => void
  onManageAgents?: () => void
  onSetPanePosition?: (position: TopicTabPosition) => void | Promise<void>
  onCreateSession?: (
    defaults: CreateAgentSessionDefaults
  ) => AgentSessionEntity | null | void | Promise<AgentSessionEntity | null | void>
  minimalNavigation: Pick<
    ReturnType<typeof useMinimalAgentSessionNavigation>,
    'opening' | 'openLatestSession' | 'openSessionList'
  >
  onShowMissingAgentSelection?: () => void | Promise<void>
  panePosition?: TopicTabPosition
  onLocalPermanentDeletePendingChange?: (id: string | null) => void
  revealRequest?: ResourceListRevealRequest
  setActiveSessionId: (id: string | null, session?: AgentSessionEntity | null) => void
}

const AgentSidePanel = ({
  activeSessionId,
  dataEnabled,
  historyRecordsActive,
  manageAgentsActive,
  agentSessionsSource,
  onActiveAgentDeleted,
  onAddAgent,
  onOpenHistoryRecords,
  onManageAgents,
  onSetPanePosition,
  onCreateSession,
  minimalNavigation,
  onShowMissingAgentSelection,
  onLocalPermanentDeletePendingChange,
  panePosition,
  revealRequest,
  setActiveSessionId
}: AgentSidePanelProps) => {
  const minimalMode = useMinimalHome()
  return (
    <ConversationNavigationPane
      className={
        minimalMode
          ? 'border-r-[0.5px] border-border [-webkit-app-region:drag] [&_[data-slot=scroll-area-scrollbar]]:[-webkit-app-region:no-drag] [&_button]:[-webkit-app-region:no-drag]'
          : undefined
      }>
      {minimalMode?.renderSidebarHeader?.(onAddAgent)}
      {minimalMode ? (
        <MinimalAgentList
          source={agentSessionsSource}
          activeSessionId={activeSessionId}
          opening={minimalNavigation.opening}
          onOpenLatestSession={minimalNavigation.openLatestSession}
          onOpenSessionList={minimalNavigation.openSessionList}
          onActiveAgentDeleted={onActiveAgentDeleted}
        />
      ) : (
        <Sessions
          agentSessionsSource={agentSessionsSource}
          activeSessionId={activeSessionId}
          dataEnabled={dataEnabled}
          historyRecordsActive={historyRecordsActive}
          manageAgentsActive={manageAgentsActive}
          setActiveSessionId={setActiveSessionId}
          onActiveAgentDeleted={onActiveAgentDeleted}
          onAddAgent={onAddAgent}
          onOpenHistoryRecords={onOpenHistoryRecords}
          onManageAgents={onManageAgents}
          onSetPanePosition={onSetPanePosition}
          panePosition={panePosition}
          revealRequest={revealRequest}
          onLocalPermanentDeletePendingChange={onLocalPermanentDeletePendingChange}
          onCreateSession={onCreateSession}
          onShowMissingAgentSelection={onShowMissingAgentSelection}
        />
      )}
      {minimalMode?.sidebarFooter}
    </ConversationNavigationPane>
  )
}

export default AgentSidePanel
