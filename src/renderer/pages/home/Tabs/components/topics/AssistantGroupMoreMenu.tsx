import { MoreHorizontal } from 'lucide-react'
import { useCallback } from 'react'
import { useTranslation } from 'react-i18next'

import { actionsToCommandMenuExtraItems } from '@renderer/components/chat/actions/actionMenuItems'
import { ResourceList } from '@renderer/components/chat/resourceList/base'
import { CommandPopupMenu } from '@renderer/components/command'
import { useSidebarAvailable } from '@renderer/hooks/useSidebarAvailable'
import type { AssistantIconType } from '@shared/data/preference/preferenceTypes'

import {
  type AssistantGroupActionContext,
  executeAssistantGroupAction,
  resolveAssistantGroupActions
} from './assistantGroupActions'

export function AssistantGroupMoreMenu({
  assistantId,
  assistantIconType,
  buttonClassName,
  deleteAssistantDisabled,
  deleteTopicsDisabled,
  disabled,
  isGroupGrouping,
  pinned,
  sidebarPinned,
  onDeleteAssistant,
  onDeleteAllTopics,
  onPermanentDeleteAssistant,
  permanentDeleteShortcut,
  onEdit,
  onSetAssistantIconType,
  onToggleGrouping,
  onTogglePin,
  onToggleSidebar
}: {
  assistantId: string
  assistantIconType: AssistantIconType
  buttonClassName?: string
  deleteAssistantDisabled?: boolean
  deleteTopicsDisabled?: boolean
  disabled?: boolean
  isGroupGrouping: boolean
  pinned: boolean
  sidebarPinned: boolean
  onDeleteAssistant: (assistantId: string) => void | Promise<void>
  onDeleteAllTopics: (assistantId: string) => void | Promise<void>
  onPermanentDeleteAssistant?: (assistantId: string) => void | Promise<void>
  permanentDeleteShortcut?: string
  onEdit: (assistantId: string) => void
  onSetAssistantIconType: (iconType: AssistantIconType) => void | Promise<void>
  onToggleGrouping: () => void | Promise<void>
  onTogglePin: (assistantId: string) => void | Promise<void>
  onToggleSidebar: (assistantId: string) => void | Promise<void>
}) {
  const sidebarAvailable = useSidebarAvailable()
  const { t } = useTranslation()
  const getExtraItems = useCallback(() => {
    const actionContext: AssistantGroupActionContext = {
      assistantId,
      assistantIconType,
      deleteAssistantDisabled,
      deleteTopicsDisabled,
      disabled,
      isGroupGrouping,
      onDeleteAssistant,
      onDeleteAllTopics,
      onPermanentDeleteAssistant,
      permanentDeleteShortcut,
      onEdit,
      onSetAssistantIconType,
      onToggleGrouping,
      onTogglePin,
      onToggleSidebar: sidebarAvailable ? onToggleSidebar : undefined,
      pinned,
      sidebarPinned,
      t
    }
    const actions = resolveAssistantGroupActions(actionContext)
    return actionsToCommandMenuExtraItems(actions, (action) => {
      void executeAssistantGroupAction(action, actionContext)
    })
  }, [
    assistantIconType,
    assistantId,
    deleteAssistantDisabled,
    deleteTopicsDisabled,
    disabled,
    isGroupGrouping,
    onDeleteAllTopics,
    onDeleteAssistant,
    onEdit,
    onPermanentDeleteAssistant,
    onSetAssistantIconType,
    onToggleGrouping,
    onTogglePin,
    onToggleSidebar,
    permanentDeleteShortcut,
    sidebarAvailable,
    pinned,
    sidebarPinned,
    t
  ])

  return (
    <CommandPopupMenu location="webcontents.context" getExtraItems={getExtraItems} align="end" side="bottom">
      <ResourceList.GroupHeaderActionButton
        type="button"
        aria-label={t('common.more')}
        className={buttonClassName}
        onClick={(event) => event.stopPropagation()}>
        <MoreHorizontal className="block" />
      </ResourceList.GroupHeaderActionButton>
    </CommandPopupMenu>
  )
}
