import type { ReactNode } from 'react'
import { useCallback, useSyncExternalStore } from 'react'

import { Tooltip } from '@cherrystudio/ui'
import { type MenuAction, CommandPopupMenu } from '@renderer/components/command'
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
  softHoverBg
}: {
  action: MessageMenuBarResolvedAction
  executeAction: (action: MessageMenuBarResolvedAction) => void | Promise<void>
  softHoverBg: boolean
}) => {
  const disabled = !action.availability.enabled
  const label = typeof action.label === 'string' ? action.label : undefined
  const completedOnly = action.id === 'copy' || action.id === 'assistant-regenerate'
  const hasFamiliarIcon = ['copy', 'user-edit', 'assistant-regenerate', 'delete', 'read-aloud'].includes(action.id)
  const tooltip = action.availability.reason ?? (hasFamiliarIcon ? undefined : action.label)
  const button = (
    <MessageActionButton
      data-stream-action={completedOnly ? action.id : undefined}
      className="message-action-button"
      aria-label={label}
      onClick={(e) => {
        e.stopPropagation()
        void executeAction(action)
      }}
      disabled={disabled}
      softHoverBg={softHoverBg}>
      {action.icon}
    </MessageActionButton>
  )

  if (!tooltip) return button

  return (
    <Tooltip content={tooltip} delay={800}>
      {button}
    </Tooltip>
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
  const resolveContributions = useCallback<() => readonly MenuAction[]>(
    () =>
      getTranslationItems().map((item) =>
        isMessageMenuBarTranslationDivider(item)
          ? { type: 'separator' as const }
          : {
              type: 'command' as const,
              id: item.key,
              label: item.label,
              enabled: item.enabled,
              run: () => {
                void item.onSelect()
              }
            }
      ),
    [getTranslationItems]
  )

  return (
    <CommandPopupMenu
      location="resource.context"
      resolveContributions={resolveContributions}
      align={align}
      side="top"
      onOpenChange={onOpenChange}
      contentClassName="[-webkit-app-region:no-drag]">
      {children}
    </CommandPopupMenu>
  )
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
  const label = typeof action.label === 'string' ? action.label : undefined

  return (
    <TranslateMenuPopover getTranslationItems={getTranslationItems} align="center" onOpenChange={onMenuOpenChange}>
      <MessageActionButton
        className="message-action-button"
        aria-label={label}
        onClick={(e) => e.stopPropagation()}
        softHoverBg={softHoverBg}>
        {action.icon}
      </MessageActionButton>
    </TranslateMenuPopover>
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
  if (!menu) return null
  return (
    <CommandPopupMenu
      {...menu}
      align="end"
      side="top"
      onOpenChange={onMenuOpenChange}
      deferActionsUntilClosed
      contentClassName="[-webkit-app-region:no-drag]">
      <MessageActionButton
        className="message-action-button"
        aria-label={action.label}
        onClick={(e) => e.stopPropagation()}
        softHoverBg={softHoverBg}>
        {action.icon}
      </MessageActionButton>
    </CommandPopupMenu>
  )
}
