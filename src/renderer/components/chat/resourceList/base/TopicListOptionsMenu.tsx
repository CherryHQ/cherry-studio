import { Bot, FolderPlus, History } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { usePreference } from '@renderer/data/hooks/usePreference'
import type { TopicDisplayMode } from '@shared/data/preference/preferenceTypes'

import { ConversationListOptionsMenu } from './ConversationListOptionsMenu'

const TOPIC_DISPLAY_OPTIONS: TopicDisplayMode[] = ['time', 'assistant']
const TOPIC_DISPLAY_LABEL_KEYS: Record<TopicDisplayMode, string> = {
  assistant: 'chat.topics.display.assistant',
  time: 'chat.topics.display.time'
}

type TopicListOptionsMenuProps = {
  historyRecordsActive?: boolean
  manageAssistantsActive?: boolean
  mode: TopicDisplayMode
  onChange: (mode: TopicDisplayMode) => void
  onCreateGroup?: () => void
  onManageAssistants?: () => void | Promise<void>
  onOpenHistoryRecords?: () => void
  sectionIds?: readonly string[]
}

export function TopicListOptionsMenu({
  historyRecordsActive,
  manageAssistantsActive,
  mode,
  onChange,
  onCreateGroup,
  onManageAssistants,
  onOpenHistoryRecords,
  sectionIds
}: TopicListOptionsMenuProps) {
  const { t } = useTranslation()
  const [sort, setSort] = usePreference('chat.topics.sort')

  return (
    <ConversationListOptionsMenu
      sort={sort}
      onSortChange={(next) => {
        void setSort(next)
      }}
      title={t('chat.topics.display.title')}
      mode={mode}
      onChange={onChange}
      options={TOPIC_DISPLAY_OPTIONS.map((option) => ({
        label: t(TOPIC_DISPLAY_LABEL_KEYS[option]),
        value: option
      }))}
      sectionToggle={
        sectionIds
          ? {
              collapseLabel: t('chat.topics.group.collapse_all'),
              expandLabel: t('chat.topics.group.expand_all'),
              ids: sectionIds
            }
          : undefined
      }
      createGroupAction={
        onCreateGroup
          ? {
              icon: <FolderPlus size={16} />,
              label: t('common.group.create'),
              onSelect: onCreateGroup
            }
          : undefined
      }
      historyAction={
        onOpenHistoryRecords
          ? {
              active: historyRecordsActive,
              icon: <History size={16} />,
              label: t('history.records.shortTitle'),
              onSelect: onOpenHistoryRecords
            }
          : undefined
      }
      manageAction={
        onManageAssistants
          ? {
              active: manageAssistantsActive,
              icon: <Bot size={16} />,
              label: t('assistants.presets.manage.title'),
              onSelect: onManageAssistants
            }
          : undefined
      }
    />
  )
}
