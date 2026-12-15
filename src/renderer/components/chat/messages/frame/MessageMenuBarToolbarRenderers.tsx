import type { ReactNode } from 'react'
import { useCallback, useRef, useState, useSyncExternalStore } from 'react'

import { Tooltip } from '@cherrystudio/ui'
import { type CommandContextMenuExtraItem, CommandPopupMenu } from '@renderer/components/command'
import { menuRegistryService } from '@renderer/services/command'

import { MessageActionButton } from './MessageActionButton'
import type {
  MessageMenuBarResolvedAction,
  MessageMenuBarToolbarRenderContext,
  MessageMenuBarTranslationItem
} from './messageMenuBarActions'

const isMessageMenuBarTranslationDivider = (
  item: MessageMenuBarTranslationItem
): item is Extract<MessageMenuBarTranslationItem, { type: 'divider' }> => 'type' in item && item.type === 'divider'

const ToolbarButton = ({
  action,
  executeAction,
  icon = action.icon,
  onPress,
  softHoverBg,
  tooltip = action.label
}: {
  action: MessageMenuBarResolvedAction
  executeAction: (action: MessageMenuBarResolvedAction) => void | Promise<void>
  icon?: ReactNode
  onPress?: () => void
  softHoverBg: boolean
  tooltip?: ReactNode | false
}) => {
  const disabled = !action.availability.enabled
  const label = typeof action.label === 'string' ? action.label : undefined
  const completedOnly = action.id === 'copy' || action.id === 'assistant-regenerate'
  const button = (
    <MessageActionButton
      data-stream-action={completedOnly ? '' : undefined}
      className="message-action-button"
      aria-label={label}
      onClick={(e) => {
        e.stopPropagation()
        onPress?.()
        void executeAction(action)
      }}
      disabled={disabled}
      softHoverBg={softHoverBg}>
      {icon}
    </MessageActionButton>
  )

  if (tooltip === false) return button

  return (
    <Tooltip content={tooltip} delay={800}>
      {button}
    </Tooltip>
  )
}

const DeleteToolbarAction = ({
  action,
  executeAction,
  softHoverBg
}: {
  action: MessageMenuBarResolvedAction
  executeAction: (action: MessageMenuBarResolvedAction) => void | Promise<void>
  softHoverBg: boolean
}) => {
  const [showDeleteTooltip, setShowDeleteTooltip] = useState(false)
  const unavailableReason = action.availability.reason

  return (
    <ToolbarButton
      action={action}
      executeAction={executeAction}
      icon={
        unavailableReason ? (
          action.icon
        ) : (
          <Tooltip content={action.label} delay={1000} isOpen={showDeleteTooltip} onOpenChange={setShowDeleteTooltip}>
            {action.icon}
          </Tooltip>
        )
      }
      onPress={() => setShowDeleteTooltip(false)}
      softHoverBg={softHoverBg}
      tooltip={unavailableReason ?? false}
    />
  )
}

const TranslateMenuPopover = ({
  children,
  getTranslationItems,
  align = 'end',
  onOpenChange
}: {
  children: ReactNode
  getTranslationItems: () => MessageMenuBarTranslationItem[]
  align?: 'start' | 'center' | 'end'
  onOpenChange?: (open: boolean) => void
}) => {
  const getExtraItems = useCallback<() => readonly CommandContextMenuExtraItem[]>(
    () =>
      getTranslationItems().map((item) =>
        isMessageMenuBarTranslationDivider(item)
          ? { type: 'separator' as const }
          : {
              type: 'item' as const,
              id: item.key,
              label: item.label,
              enabled: item.enabled,
              onSelect: () => {
                void item.onSelect()
              }
            }
      ),
    [getTranslationItems]
  )

  return (
    <CommandPopupMenu
      location="resource.context"
      getExtraItems={getExtraItems}
      align={align}
      side="top"
      onOpenChange={onOpenChange}
      contentClassName="[-webkit-app-region:no-drag]">
      {children}
    </CommandPopupMenu>
  )
}

const useMenuTooltipState = (onOpenChange?: (open: boolean) => void) => {
  const [isMenuOpen, setIsMenuOpen] = useState(false)
  const [isTooltipOpen, setIsTooltipOpen] = useState(false)
  const isMenuOpenRef = useRef(false)
  const suppressTooltipRef = useRef(false)

  const handleMenuOpenChange = (open: boolean) => {
    isMenuOpenRef.current = open
    suppressTooltipRef.current = !open
    setIsMenuOpen(open)
    setIsTooltipOpen(false)
    onOpenChange?.(open)
  }

  const handleTooltipOpenChange = (open: boolean) => {
    setIsTooltipOpen(open && !isMenuOpenRef.current && !suppressTooltipRef.current)
  }

  const releaseTooltipSuppression = () => {
    suppressTooltipRef.current = false
  }

  return {
    tooltipOpen: !isMenuOpen && isTooltipOpen,
    handleMenuOpenChange,
    handleTooltipOpenChange,
    tooltipTriggerProps: {
      onPointerEnter: releaseTooltipSuppression,
      onPointerLeave: releaseTooltipSuppression,
      onBlur: releaseTooltipSuppression
    }
  }
}

export function renderDefaultToolbarAction({ action, executeAction, softHoverBg }: MessageMenuBarToolbarRenderContext) {
  return <ToolbarButton action={action} executeAction={executeAction} softHoverBg={softHoverBg} />
}

export function renderModelPickerToolbarAction({
  action,
  actionContext,
  softHoverBg,
  onMenuOpenChange
}: MessageMenuBarToolbarRenderContext) {
  const label = typeof action.label === 'string' ? action.label : undefined

  return (
    <span className="contents" onClick={(event) => event.stopPropagation()}>
      <Tooltip content={action.label} delay={800}>
        {actionContext.actions.renderRegenerateModelPicker?.({
          message: actionContext.message,
          messageParts: actionContext.messageParts,
          trigger: (
            <MessageActionButton className="message-action-button" aria-label={label} softHoverBg={softHoverBg}>
              {action.icon}
            </MessageActionButton>
          ),
          onOpenChange: onMenuOpenChange
        }) ?? null}
      </Tooltip>
    </span>
  )
}

export function renderTranslateToolbarAction({
  action,
  actionContext,
  executeAction,
  softHoverBg,
  hasTranslationItems,
  getTranslationItems,
  onMenuOpenChange
}: MessageMenuBarToolbarRenderContext) {
  if (actionContext.isTranslating) {
    const label = actionContext.t('translate.stop')
    return (
      <Tooltip content={label}>
        <MessageActionButton
          className="message-action-button"
          aria-label={label}
          onClick={(e) => {
            e.stopPropagation()
            void executeAction(action)
          }}
          softHoverBg={softHoverBg}>
          {action.icon}
        </MessageActionButton>
      </Tooltip>
    )
  }

  if (!hasTranslationItems) return null

  const handleMenuOpenChange = (open: boolean) => {
    if (open) {
      actionContext.actions.requestTranslationLanguages?.()
    }
    onMenuOpenChange?.(open)
  }

  return (
    <TranslateToolbarAction
      action={action}
      getTranslationItems={getTranslationItems}
      softHoverBg={softHoverBg}
      onMenuOpenChange={handleMenuOpenChange}
    />
  )
}

const TranslateToolbarAction = ({
  action,
  getTranslationItems,
  softHoverBg,
  onMenuOpenChange
}: {
  action: MessageMenuBarResolvedAction
  getTranslationItems: () => MessageMenuBarTranslationItem[]
  softHoverBg: boolean
  onMenuOpenChange?: (open: boolean) => void
}) => {
  const { handleMenuOpenChange, handleTooltipOpenChange, tooltipOpen, tooltipTriggerProps } =
    useMenuTooltipState(onMenuOpenChange)
  const label = typeof action.label === 'string' ? action.label : undefined

  return (
    <Tooltip content={action.label} delay={1200} isOpen={tooltipOpen} onOpenChange={handleTooltipOpenChange}>
      <TranslateMenuPopover
        getTranslationItems={getTranslationItems}
        align="center"
        onOpenChange={handleMenuOpenChange}>
        <MessageActionButton
          className="message-action-button"
          aria-label={label}
          onClick={(e) => e.stopPropagation()}
          softHoverBg={softHoverBg}
          {...tooltipTriggerProps}>
          {action.icon}
        </MessageActionButton>
      </TranslateMenuPopover>
    </Tooltip>
  )
}

export function renderMoreMenuToolbarAction(props: MessageMenuBarToolbarRenderContext) {
  if (!props.menu) return null
  return props.hasMenuActions ? <MoreMenuToolbarAction {...props} /> : <ContributedMoreMenu {...props} />
}

function ContributedMoreMenu(props: MessageMenuBarToolbarRenderContext) {
  const menu = props.menu
  const available = useSyncExternalStore(
    menuRegistryService.subscribe,
    () => !!menu && menuRegistryService.has(menu.location)
  )
  return available ? <MoreMenuToolbarAction {...props} /> : null
}

function MoreMenuToolbarAction({ action, menu, softHoverBg, onMenuOpenChange }: MessageMenuBarToolbarRenderContext) {
  const { handleMenuOpenChange, handleTooltipOpenChange, tooltipOpen, tooltipTriggerProps } =
    useMenuTooltipState(onMenuOpenChange)
  if (!menu) return null
  return (
    <Tooltip content={action.label} delay={800} isOpen={tooltipOpen} onOpenChange={handleTooltipOpenChange}>
      <CommandPopupMenu
        {...menu}
        align="end"
        side="top"
        onOpenChange={handleMenuOpenChange}
        deferActionsUntilClosed
        contentClassName="[-webkit-app-region:no-drag]">
        <MessageActionButton
          className="message-action-button"
          aria-label={action.label}
          onClick={(e) => e.stopPropagation()}
          softHoverBg={softHoverBg}
          {...tooltipTriggerProps}>
          {action.icon}
        </MessageActionButton>
      </CommandPopupMenu>
    </Tooltip>
  )
}

export function renderDeleteToolbarAction({ action, executeAction, softHoverBg }: MessageMenuBarToolbarRenderContext) {
  return <DeleteToolbarAction action={action} executeAction={executeAction} softHoverBg={softHoverBg} />
}
