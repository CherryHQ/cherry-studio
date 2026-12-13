import { Bot, FolderPlus, History } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { usePreference } from '@renderer/data/hooks/usePreference'
import type { AgentSessionDisplayMode } from '@shared/data/preference/preferenceTypes'

import { ConversationListOptionsMenu } from './ConversationListOptionsMenu'

const SESSION_DISPLAY_OPTIONS: AgentSessionDisplayMode[] = ['time', 'workdir', 'agent']
export const SESSION_DISPLAY_LABEL_KEYS: Record<AgentSessionDisplayMode, string> = {
  agent: 'agent.session.display.agent',
  time: 'agent.session.display.time',
  workdir: 'agent.session.display.workdir'
}

type SessionListOptionsMenuProps = {
  historyRecordsActive?: boolean
  manageAgentsActive?: boolean
  mode: AgentSessionDisplayMode
  onChange: (mode: AgentSessionDisplayMode) => void
  onCreateGroup?: () => void
  onManageAgents?: () => void | Promise<void>
  onOpenHistoryRecords?: () => void
  sectionIds?: readonly string[]
}

export function SessionListOptionsMenu({
  historyRecordsActive,
  manageAgentsActive,
  mode,
  onChange,
  onCreateGroup,
  onManageAgents,
  onOpenHistoryRecords,
  sectionIds
}: SessionListOptionsMenuProps) {
  const { t } = useTranslation()
  const [sort, setSort] = usePreference('agent.session.sort')

  return (
    <ConversationListOptionsMenu
      sort={sort}
      onSortChange={(next) => {
        void setSort(next)
      }}
      title={t('agent.session.display.title')}
      mode={mode}
      onChange={onChange}
      options={SESSION_DISPLAY_OPTIONS.map((option) => ({
        label: t(SESSION_DISPLAY_LABEL_KEYS[option]),
        value: option
      }))}
      sectionToggle={
        sectionIds
          ? {
              collapseLabel: t('agent.session.group.collapse_all'),
              expandLabel: t('agent.session.group.expand_all'),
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
        onManageAgents
          ? {
              active: manageAgentsActive,
              icon: <Bot size={16} />,
              label: t('agent.manage.title'),
              onSelect: onManageAgents
            }
          : undefined
      }
    />
  )
}
