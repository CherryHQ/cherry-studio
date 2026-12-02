import type { ReactNode } from 'react'
import { useCallback, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { ConfirmDialog, Tooltip } from '@cherrystudio/ui'
import { actionsToCommandMenuExtraItems } from '@renderer/components/chat/actions/actionMenuItems'
import { type CommandContextMenuExtraItem, CommandPopupMenu } from '@renderer/components/command'
import { cn } from '@renderer/utils/style'

import { MessageActionButton } from './MessageActionButton'
import type {
  MessageMenuBarResolvedAction,
  MessageMenuBarToolbarRenderContext,
  MessageMenuBarTranslationItem
} from './messageMenuBarActions'

const isMessageMenuBarTranslationDivider = (
  item: MessageMenuBarTranslationItem
): item is Extract<MessageMenuBarTranslationItem, { type: 'divider' }> => 'type' in item && item.type === 'divider'

const ConfirmActionButton = ({
  children,
  destructive,
  title,
  confirmText,
  disabled,
  onConfirm,
  onOpenChange
}: {
  children: (open: () => void) => ReactNode
  destructive?: boolean
  title: ReactNode
  confirmText?: string
  disabled?: boolean
  onConfirm: () => void | Promise<void>
  onOpenChange?: (open: boolean) => void
}) => {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)

  const handleOpenChange = (nextOpen: boolean) => {
    // Only block opening when disabled — never block closing, or a disable that
    // lands while the dialog is open (e.g. streaming starts) would trap it open.
    if (nextOpen && disabled) return
    setOpen(nextOpen)
    onOpenChange?.(nextOpen)
  }

  return (
    <>
      {children(() => handleOpenChange(true))}
      <ConfirmDialog
        open={open}
        onOpenChange={handleOpenChange}
        title={title}
        confirmText={confirmText ?? t('common.confirm')}
        cancelText={t('common.cancel')}
        destructive={destructive}
        onConfirm={onConfirm}
      />
    </>
  )
}

const ActionButtonWithConfirm = ({
  action,
  buttonClassName,
  executeAction,
  icon = action.icon,
  onConfirmOpen,
  softHoverBg,
  tooltip = action.label
}: {
  action: MessageMenuBarResolvedAction
  buttonClassName?: string
  executeAction: (action: MessageMenuBarResolvedAction) => void | Promise<void>
  icon?: ReactNode
  onConfirmOpen?: () => void
  softHoverBg: boolean
  tooltip?: ReactNode | false
}) => {
  const disabled = !action.availability.enabled
  const label = typeof action.label === 'string' ? action.label : undefined
  const button = (
    <MessageActionButton
      className={cn('message-action-button', buttonClassName)}
      aria-label={label}
      onClick={(e) => {
        e.stopPropagation()
        if (!action.confirm) {
          void executeAction(action)
        }
      }}
      disabled={disabled}
      softHoverBg={softHoverBg}>
      {icon}
    </MessageActionButton>
  )

  const content = action.confirm ? (
    <ConfirmActionButton
      title={action.confirm.title}
      destructive={action.confirm.destructive}
      confirmText={action.confirm.confirmText}
      onConfirm={() => executeAction(action)}
      onOpenChange={(open) => open && onConfirmOpen?.()}
      disabled={disabled}>
      {(open) => (
        <MessageActionButton
          className={cn('message-action-button', buttonClassName)}
          aria-label={label}
          onClick={(e) => {
            e.stopPropagation()
            open()
          }}
          disabled={disabled}
          softHoverBg={softHoverBg}>
          {icon}
        </MessageActionButton>
      )}
    </ConfirmActionButton>
  ) : (
    button
  )

  if (tooltip === false) return content

  return (
    <Tooltip content={tooltip} delay={800}>
      {content}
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
    <ActionButtonWithConfirm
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
      onConfirmOpen={() => setShowDeleteTooltip(false)}
      softHoverBg={softHoverBg}
      tooltip={unavailableReason ?? false}
    />
  )
}

const MessageActionMenuPopover = ({
  getMenuActions,
  align = 'end',
  children,
  onAction,
  onOpenChange
}: {
  getMenuActions: () => MessageMenuBarResolvedAction[]
  align?: 'start' | 'center' | 'end'
  children: ReactNode
  onAction: (action: MessageMenuBarResolvedAction) => void | Promise<void>
  onOpenChange?: (open: boolean) => void
}) => {
  const getExtraItems = useCallback(
    () =>
      actionsToCommandMenuExtraItems(getMenuActions(), (action) => {
        void onAction(action)
      }).map((item) => (item.type === 'item' && item.id === 'edit' ? { ...item, executeImmediately: true } : item)),
    [getMenuActions, onAction]
  )

  return (
    <CommandPopupMenu
      location="webcontents.context"
      getExtraItems={getExtraItems}
      align={align}
      side="top"
      onOpenChange={onOpenChange}
      deferActionsUntilClosed
      contentClassName="[-webkit-app-region:no-drag]">
      {children}
    </CommandPopupMenu>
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
      location="webcontents.context"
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
  return <ActionButtonWithConfirm action={action} executeAction={executeAction} softHoverBg={softHoverBg} />
}

export function renderReadAloudToolbarAction({
  action,
  executeAction,
  softHoverBg
}: MessageMenuBarToolbarRenderContext) {
  return (
    <ActionButtonWithConfirm
      action={action}
      // Enlarged 36x36px hit target with extra spacing before Regenerate actions (#25232).
      buttonClassName="size-9 p-2 ml-1 mr-3"
      executeAction={executeAction}
      softHoverBg={softHoverBg}
    />
  )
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

export function renderMoreMenuToolbarAction({
  action,
  executeAction,
  hasMenuActions,
  getMenuActions,
  softHoverBg,
  onMenuOpenChange
}: MessageMenuBarToolbarRenderContext) {
  if (!hasMenuActions) return null

  return (
    <MoreMenuToolbarAction
      action={action}
      executeAction={executeAction}
      getMenuActions={getMenuActions}
      softHoverBg={softHoverBg}
      onMenuOpenChange={onMenuOpenChange}
    />
  )
}

const MoreMenuToolbarAction = ({
  action,
  executeAction,
  getMenuActions,
  softHoverBg,
  onMenuOpenChange
}: {
  action: MessageMenuBarResolvedAction
  executeAction: (action: MessageMenuBarResolvedAction) => void | Promise<void>
  getMenuActions: () => MessageMenuBarResolvedAction[]
  softHoverBg: boolean
  onMenuOpenChange?: (open: boolean) => void
}) => {
  const { handleMenuOpenChange, handleTooltipOpenChange, tooltipOpen, tooltipTriggerProps } =
    useMenuTooltipState(onMenuOpenChange)
  const label = typeof action.label === 'string' ? action.label : undefined

  return (
    <Tooltip content={action.label} delay={800} isOpen={tooltipOpen} onOpenChange={handleTooltipOpenChange}>
      <MessageActionMenuPopover
        getMenuActions={getMenuActions}
        align="end"
        onAction={executeAction}
        onOpenChange={handleMenuOpenChange}>
        <MessageActionButton
          className="message-action-button"
          aria-label={label}
          onClick={(e) => e.stopPropagation()}
          softHoverBg={softHoverBg}
          {...tooltipTriggerProps}>
          {action.icon}
        </MessageActionButton>
      </MessageActionMenuPopover>
    </Tooltip>
  )
}

export function renderDeleteToolbarAction({ action, executeAction, softHoverBg }: MessageMenuBarToolbarRenderContext) {
  return <DeleteToolbarAction action={action} executeAction={executeAction} softHoverBg={softHoverBg} />
}
