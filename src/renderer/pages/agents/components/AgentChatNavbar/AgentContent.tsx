import type { ReactNode } from 'react'

import { usePreference } from '@data/hooks/usePreference'
import { ConversationSidebarToggleButton } from '@renderer/components/chat/shell/ConversationSidebarToggleButton'
import { ConversationTopBarPortalHost } from '@renderer/components/chat/shell/ConversationTopBarPortal'
import type { AgentEntity } from '@shared/data/types/agent'

import Tools from './Tools'

type AgentContentProps = {
  activeAgent: AgentEntity | null
  centerControls?: ReactNode
  conversationControls?: ReactNode
  tools?: ReactNode
  showSidebarControls?: boolean
  sidebarOpen?: boolean
  onSidebarToggle?: () => void
}

const AgentContent = ({
  activeAgent,
  centerControls,
  conversationControls,
  tools,
  showSidebarControls = true,
  sidebarOpen,
  onSidebarToggle
}: AgentContentProps) => {
  const [preferredShowSidebar] = usePreference('topic.tab.show')
  const showSidebar = sidebarOpen ?? preferredShowSidebar

  return (
    <div className="flex w-full items-center justify-between">
      <div data-navbar-left-occupant className="flex min-w-0 flex-1 items-center overflow-hidden">
        {showSidebarControls && (
          <ConversationSidebarToggleButton
            sidebarOpen={showSidebar}
            onSidebarToggle={onSidebarToggle}
            tooltipPlacement={showSidebar ? undefined : 'right'}
          />
        )}
        <ConversationTopBarPortalHost>{conversationControls}</ConversationTopBarPortalHost>
      </div>
      {centerControls && (
        <div
          data-navbar-center-occupant
          className="mx-2 flex shrink-0 items-center justify-center [-webkit-app-region:no-drag]">
          {centerControls}
        </div>
      )}
      <div
        data-navbar-right-occupant
        className={centerControls ? 'flex flex-1 shrink-0 items-center justify-end' : 'flex shrink-0 items-center'}>
        {activeAgent && <Tools>{tools}</Tools>}
      </div>
    </div>
  )
}

export default AgentContent
