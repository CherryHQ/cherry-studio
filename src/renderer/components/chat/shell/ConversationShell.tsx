import type { ReactNode, Ref } from 'react'

import { QuickPanelProvider } from '@renderer/components/QuickPanel'
import useMacTransparentWindow from '@renderer/hooks/useMacTransparentWindow'
import { useMinimalMode } from '@renderer/hooks/useMinimalMode'
import { useWindowFrame } from '@renderer/hooks/useWindowFrame'
import type { PaneManualToggleSignal } from '@renderer/types/conversationLayout'
import { cn } from '@renderer/utils/style'

import { useOptionalRightPanelState } from '../panes/Shell'
import { ChatAppShell } from './ChatAppShell'
import { ConversationTopBarPortalProvider } from './ConversationTopBarPortal'
import type { ChatPanePosition } from './paneLayout'

export interface ConversationShellProps {
  id?: string
  className?: string
  pane?: ReactNode
  transparentNavigation?: boolean
  navigationToggle?: ReactNode
  paneOpen?: boolean
  panePosition?: ChatPanePosition
  renderMainHeader?: (topBar: ReactNode) => ReactNode
  hideLeftPane?: boolean
  topBar?: ReactNode
  topRightTool?: ReactNode
  showTopRightToolWhenPaneOpen?: boolean
  center: ReactNode
  sidePanel?: ReactNode
  centerOverlay?: ReactNode
  /** Overlay scoped to the center area but rendered above the center's transform/stacking layer. */
  centerTopOverlay?: ReactNode
  overlay?: ReactNode
  rightPane?: ReactNode
  bottomPane?: ReactNode
  bottomPaneMaximized?: boolean
  centerId?: string
  centerRef?: Ref<HTMLDivElement>
  centerClassName?: string
  onPaneCollapse?: () => void
  onPaneAutoCollapseChange?: (collapsed: boolean) => void
  paneManualToggle?: PaneManualToggleSignal
}

export default function ConversationShell({
  id,
  className,
  pane,
  transparentNavigation = false,
  navigationToggle,
  paneOpen,
  panePosition,
  renderMainHeader,
  hideLeftPane,
  topBar,
  topRightTool,
  showTopRightToolWhenPaneOpen = false,
  center,
  sidePanel,
  centerOverlay,
  centerTopOverlay,
  overlay,
  rightPane,
  bottomPane,
  bottomPaneMaximized = false,
  centerId,
  centerRef,
  centerClassName,
  onPaneCollapse,
  onPaneAutoCollapseChange,
  paneManualToggle
}: ConversationShellProps) {
  const { mode } = useWindowFrame()
  const isWindow = mode === 'window'
  const isMacTransparentWindow = useMacTransparentWindow()
  const mainRegionClassName = isMacTransparentWindow
    ? 'bg-[oklch(from_var(--background)_l_c_h_/_0.3)]'
    : 'bg-[color-mix(in_oklab,oklch(from_var(--background)_l_c_h_/_1),var(--sidebar)_40%)]'

  const resolvedTopBar = topRightTool ? (
    <ConversationShellTopBar
      topRightTool={topRightTool}
      showTopRightToolWhenPaneOpen={showTopRightToolWhenPaneOpen}
      bottomPaneMaximized={bottomPaneMaximized}>
      {topBar}
    </ConversationShellTopBar>
  ) : (
    topBar
  )
  return (
    <div
      id={id}
      data-ui="chat.view"
      className={cn(
        'relative flex h-full min-h-0 flex-1 overflow-hidden',
        isWindow && !transparentNavigation && 'bg-background',
        !isWindow && 'rounded-tl-[10px] rounded-bl-[10px]',
        className
      )}>
      <QuickPanelProvider>
        <ConversationTopBarPortalProvider>
          <ChatAppShell
            mainRegionClassName={transparentNavigation ? mainRegionClassName : undefined}
            mainHeader={renderMainHeader?.(resolvedTopBar)}
            pane={pane}
            paneOpen={paneOpen}
            panePosition={panePosition}
            hideLeftPane={hideLeftPane}
            topBar={renderMainHeader ? undefined : resolvedTopBar}
            centerContent={center}
            sidePanel={sidePanel}
            centerOverlay={centerOverlay}
            centerTopOverlay={centerTopOverlay}
            rightPane={rightPane}
            bottomPane={bottomPane}
            bottomPaneMaximized={bottomPaneMaximized}
            overlay={overlay}
            centerId={centerId}
            centerRef={centerRef}
            centerClassName={cn(
              !isWindow && 'bg-[color:var(--shell-conversation-surface,transparent)]',
              !isWindow && !hideLeftPane && 'bg-[image:var(--shell-conversation-top-background,none)]',
              centerClassName
            )}
            onPaneCollapse={onPaneCollapse}
            onPaneAutoCollapseChange={onPaneAutoCollapseChange}
            paneManualToggle={paneManualToggle}
          />
        </ConversationTopBarPortalProvider>
      </QuickPanelProvider>
      {navigationToggle}
    </div>
  )
}

type TopBarProps = {
  topRightTool?: ReactNode
  showTopRightToolWhenPaneOpen: boolean
  bottomPaneMaximized?: boolean
  children?: ReactNode
}

const ConversationShellTopBar = ({
  topRightTool,
  showTopRightToolWhenPaneOpen,
  bottomPaneMaximized = false,
  children
}: TopBarProps) => {
  const minimal = useMinimalMode()
  const presentationState = useOptionalRightPanelState()
  const maximized = (presentationState?.presentationMaximized ?? false) || bottomPaneMaximized
  const open = presentationState?.presentationOpen ?? false
  const minimalHome = minimal?.enabled && minimal.isHome
  const shouldShowTopRightTool = !maximized && (!open || (showTopRightToolWhenPaneOpen && !minimalHome))
  return (
    <div data-conversation-shell-topbar className="relative flex h-fit w-full min-w-0 items-center">
      <div data-conversation-shell-topbar-content className="min-w-0 flex-1">
        {children}
      </div>
      {shouldShowTopRightTool && (
        <div
          data-conversation-shell-topbar-right
          data-navbar-right-occupant
          className={cn(
            'z-20 flex h-(--navbar-height) shrink-0 items-center gap-0.5 [-webkit-app-region:no-drag]',
            minimalHome && '[--muted-foreground:var(--foreground)]'
          )}>
          {topRightTool}
        </div>
      )}
      {shouldShowTopRightTool && (
        <div data-conversation-shell-right-spacer aria-hidden="true" className="w-2 shrink-0" />
      )}
    </div>
  )
}
