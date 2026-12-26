import { t } from 'i18next'
import { PanelLeft } from 'lucide-react'
import type { ComponentProps } from 'react'

import type { TooltipProps } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { usePreference } from '@data/hooks/usePreference'
import { CommandTooltip } from '@renderer/components/command'
import NavbarIcon from '@renderer/components/NavbarIcon'

type ConversationSidebarToggleButtonProps = Omit<
  ComponentProps<typeof NavbarIcon>,
  'aria-pressed' | 'children' | 'onClick' | 'tone'
> & {
  onSidebarToggle?: () => void
  sidebarOpen?: boolean
  tooltipDelay?: TooltipProps['delay']
  tooltipPlacement?: TooltipProps['placement']
}

export function ConversationSidebarToggleButton({
  className,
  onSidebarToggle,
  sidebarOpen,
  tooltipDelay = 800,
  tooltipPlacement,
  ...buttonProps
}: ConversationSidebarToggleButtonProps) {
  const [preferredShowSidebar, setShowSidebar] = usePreference('topic.tab.show')
  const showSidebar = sidebarOpen ?? preferredShowSidebar
  const label = showSidebar ? t('navbar.hide_sidebar') : t('navbar.show_sidebar')

  const toggleShowSidebar = () => {
    if (onSidebarToggle) {
      onSidebarToggle()
      return
    }

    void setShowSidebar(!showSidebar)
  }

  return (
    <CommandTooltip command="app.sidebar.toggle" label={label} placement={tooltipPlacement} delay={tooltipDelay}>
      <NavbarIcon
        tone="conversation"
        className={cn('[&>svg]:!size-3.5', className)}
        aria-label={label}
        aria-pressed={showSidebar}
        onClick={toggleShowSidebar}
        {...buttonProps}>
        <PanelLeft aria-hidden="true" />
      </NavbarIcon>
    </CommandTooltip>
  )
}
