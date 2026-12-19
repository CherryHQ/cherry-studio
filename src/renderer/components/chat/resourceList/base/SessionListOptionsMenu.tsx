import { Bot, FolderPlus, History } from 'lucide-react'
import { useCallback, useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { getPluginI18nNamespace } from '@cherrystudio/plugin-sdk/ui'
import { useAgentSessionSidebarBadgeContributions } from '@renderer/components/plugins/AgentSessionSidebarBadgeSlots'
import { PluginIcon } from '@renderer/components/plugins/PluginIcon'
import { usePreference } from '@renderer/data/hooks/usePreference'
import { usePluginsI18nVersion } from '@renderer/services/plugins/uiPluginRegistry'
import {
  getSidebarBadgeSlotPreferenceKey,
  isSessionShowSlotEnabled,
  normalizeAgentSessionShowConfig
} from '@renderer/utils/chat/sessionShowHelpers'
import type { AgentSessionDisplayMode, AgentSessionShowField } from '@shared/data/preference/preferenceTypes'
import type { AgentSessionShowConfig } from '@shared/data/types/conversationList'

import { ConversationListOptionsMenu, type ConversationListShowMenu } from './ConversationListOptionsMenu'

const SESSION_DISPLAY_OPTIONS: AgentSessionDisplayMode[] = ['time', 'workdir', 'agent']
export const SESSION_DISPLAY_LABEL_KEYS: Record<AgentSessionDisplayMode, string> = {
  agent: 'agent.session.display.agent',
  time: 'agent.session.display.time',
  workdir: 'agent.session.display.workdir'
}

const SESSION_SHOW_FIELD_LABEL_KEYS: Record<AgentSessionShowField, string> = {
  agentAvatar: 'agent.session.show.agent_avatar',
  time: 'agent.session.show.time',
  project: 'agent.session.show.project',
  model: 'agent.session.show.model'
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
  const { i18n, t } = useTranslation()
  const [sort, setSort] = usePreference('agent.session.sort')
  const [rawShowConfig, setShowConfig] = usePreference('agent.session.show')
  const badgeContributions = useAgentSessionSidebarBadgeContributions()
  const badgePluginIds = useMemo(() => badgeContributions.map((entry) => entry.pluginId), [badgeContributions])
  const pluginI18nVersion = usePluginsI18nVersion(badgePluginIds)
  const showConfig = useMemo(() => normalizeAgentSessionShowConfig(rawShowConfig), [rawShowConfig])

  const updateShowConfig = useCallback(
    (updater: (current: AgentSessionShowConfig) => AgentSessionShowConfig) => {
      void setShowConfig((current) => updater(normalizeAgentSessionShowConfig(current))).catch(() => {
        // usePreference logs failures and PreferenceService restores the confirmed value.
      })
    },
    [setShowConfig]
  )

  const showMenu = useMemo<ConversationListShowMenu>(() => {
    void pluginI18nVersion
    const groupedHint = t('agent.session.show.grouped_hint')
    const toggleBuiltin = (field: AgentSessionShowField, checked: boolean) => {
      updateShowConfig((current) => ({
        ...current,
        [field]: checked
      }))
    }
    const builtinOptions = (
      [
        { field: 'agentAvatar', suppressed: mode === 'agent' },
        { field: 'time', suppressed: mode === 'time' },
        { field: 'project', suppressed: mode === 'workdir' },
        { field: 'model', suppressed: false }
      ] as const
    ).map(({ field, suppressed }) => ({
      id: field,
      label: t(SESSION_SHOW_FIELD_LABEL_KEYS[field]),
      checked: showConfig[field],
      suppressedByGroup: suppressed,
      suppressedLabel: suppressed ? groupedHint : undefined,
      onToggle: (checked: boolean) => toggleBuiltin(field, checked)
    }))

    const pluginOptions = badgeContributions.map((entry) => {
      const slotKey = getSidebarBadgeSlotPreferenceKey(entry.pluginId, entry.contribution.id)
      const label = entry.contribution.labelKey
        ? i18n.t(entry.contribution.labelKey, {
            ns: [getPluginI18nNamespace(entry.pluginId), 'translation'],
            defaultValue: entry.contribution.id
          })
        : entry.contribution.id
      const hasIcon = Boolean(entry.contribution.icon || entry.contribution.svgIcon)
      return {
        id: slotKey,
        label,
        checked: isSessionShowSlotEnabled(showConfig, slotKey, entry.contribution.defaultVisible ?? false),
        icon: hasIcon ? (
          <PluginIcon
            icon={entry.contribution.icon}
            svgIcon={entry.contribution.svgIcon}
            size={14}
            className="shrink-0 text-muted-foreground"
          />
        ) : undefined,
        onToggle: (checked: boolean) => {
          updateShowConfig((current) => ({
            ...current,
            slots: {
              ...current.slots,
              [slotKey]: checked
            }
          }))
        }
      }
    })

    const enabledCount = [...builtinOptions, ...pluginOptions].filter((option) => option.checked).length

    return {
      label: t('agent.session.show.title'),
      summary: enabledCount > 0 ? String(enabledCount) : undefined,
      sections: [
        { id: 'builtin', options: builtinOptions },
        ...(pluginOptions.length > 0 ? [{ id: 'plugins', options: pluginOptions }] : [])
      ]
    }
  }, [badgeContributions, showConfig, i18n, mode, pluginI18nVersion, t, updateShowConfig])

  return (
    <ConversationListOptionsMenu
      sort={sort}
      onSortChange={(next) => {
        void setSort(next)
      }}
      showMenu={showMenu}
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
