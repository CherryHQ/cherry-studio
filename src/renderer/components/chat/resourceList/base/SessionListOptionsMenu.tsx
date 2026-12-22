import { Bot, FolderPlus, History, Funnel, RotateCcw } from 'lucide-react'
import { Fragment, useCallback, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { getPluginI18nNamespace } from '@cherrystudio/plugin-sdk/ui'
import {
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuPortal,
  DropdownMenuSubContent,
  DropdownMenuCheckboxItem,
  DropdownMenuSeparator,
  DropdownMenuItem
} from '@cherrystudio/ui'
import { useAgentSessionSidebarBadgeContributions } from '@renderer/components/plugins/AgentSessionSidebarBadgeSlots'
import { PluginIcon } from '@renderer/components/plugins/PluginIcon'
import { usePreference } from '@renderer/data/hooks/usePreference'
import { usePluginsI18nVersion } from '@renderer/services/plugins/uiPluginRegistry'
import {
  getSidebarBadgeSlotPreferenceKey,
  getSuppressedShowFieldForDisplayMode,
  isSessionShowSlotEnabled,
  normalizeAgentSessionShowConfig
} from '@renderer/utils/chat/sessionShowHelpers'
import type {
  AgentSessionDisplayMode,
  AgentSessionFilter,
  AgentSessionShowField
} from '@shared/data/preference/preferenceTypes'
import { getDefaultValue } from '@shared/data/preference/preferenceUtils'
import type { AgentSessionShowConfig } from '@shared/data/types/conversationList'

import { ConversationListOptionsMenu, type ConversationListShowMenu } from './ConversationListOptionsMenu'

const SESSION_DISPLAY_OPTIONS: AgentSessionDisplayMode[] = ['time', 'workdir', 'agent', 'status']
export const SESSION_DISPLAY_LABEL_KEYS: Record<AgentSessionDisplayMode, string> = {
  agent: 'agent.session.display.agent',
  status: 'agent.session.display.status',
  time: 'agent.session.display.time',
  workdir: 'agent.session.display.workdir'
}

const SESSION_SHOW_FIELD_LABEL_KEYS: Record<AgentSessionShowField, string> = {
  agentAvatar: 'agent.session.show.agent_avatar',
  time: 'agent.session.show.time',
  project: 'agent.session.show.project',
  model: 'agent.session.show.model'
}

const FILTER_SECTIONS = [
  ['agent.session.filter.source', ['ordinary', 'scheduled', 'channel', 'imported']],
  ['agent.session.display.status', ['needs-you', 'active', 'idle', 'done']],
  ['chat.profile_pane.workspace.title', ['system', 'user']]
] as const
const FILTER_LABELS: Record<AgentSessionFilter, string> = {
  ordinary: 'agent.session.filter.ordinary',
  scheduled: 'settings.scheduledTasks.title',
  channel: 'agent.session.filter.channel',
  imported: 'agent.session.filter.imported',
  active: 'agent.session.group.status.active',
  idle: 'agent.session.group.status.idle',
  'needs-you': 'agent.session.group.status.needs_you',
  done: 'agent.session.group.status.done',
  system: 'agent.session.filter.system',
  user: 'agent.session.filter.user'
}

function SessionFilterMenu({ panel }: { panel: boolean }) {
  const { t } = useTranslation()
  const key = panel ? 'agent.session.panel_hidden_filters' : 'agent.session.hidden_filters'
  const [value, setHidden] = usePreference(key)
  const defaults = getDefaultValue(key)
  const hidden = Array.isArray(value) ? value : defaults
  const customized = hidden.length !== defaults.length || defaults.some((id) => !hidden.includes(id))
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        <Funnel size={16} />
        <span className="flex-1">{t('agent.session.filter.title')}</span>
        {customized && <span className="text-muted-foreground text-xs">{t('agent.session.filter.custom')}</span>}
      </DropdownMenuSubTrigger>
      <DropdownMenuPortal>
        <DropdownMenuSubContent
          // Radix can flip side menus but cannot shift them horizontally when neither side fits.
          className={
            'max-h-(--radix-dropdown-menu-content-available-height) max-w-dvw min-w-[min(11rem,100dvw)] overflow-x-hidden overflow-y-auto overscroll-contain wrap-anywhere ' +
            'data-[side=left]:translate-x-[max(0px,calc(100%_-_var(--radix-dropdown-menu-content-available-width)))] ' +
            'data-[side=right]:translate-x-[min(0px,calc(var(--radix-dropdown-menu-content-available-width)_-_100%))]'
          }>
          {FILTER_SECTIONS.map(([label, ids], index) => (
            <Fragment key={label}>
              {index > 0 && <DropdownMenuSeparator />}
              <div className="px-2 py-1 text-muted-foreground text-xs">{t(label)}</div>
              {ids.map((id) => (
                <DropdownMenuCheckboxItem
                  key={id}
                  checked={!hidden.includes(id)}
                  disabled={ids.every((other) => other === id || hidden.includes(other))}
                  onSelect={(event) => event.preventDefault()}
                  onCheckedChange={(checked) =>
                    void setHidden(checked ? hidden.filter((item) => item !== id) : [...hidden, id])
                  }>
                  {t(FILTER_LABELS[id])}
                </DropdownMenuCheckboxItem>
              ))}
            </Fragment>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            disabled={!customized}
            onSelect={(event) => {
              event.preventDefault()
              void setHidden(defaults)
            }}>
            <RotateCcw size={16} />
            {t('agent.session.filter.reset')}
          </DropdownMenuItem>
        </DropdownMenuSubContent>
      </DropdownMenuPortal>
    </DropdownMenuSub>
  )
}

type SessionListOptionsMenuProps = {
  placement?: 'sidebar' | 'agent-rail' | 'right-panel'
  hasAgentFilter?: boolean
  historyRecordsActive?: boolean
  manageAgentsActive?: boolean
  mode: AgentSessionDisplayMode
  onChange?: (mode: AgentSessionDisplayMode) => void
  onCreateGroup?: () => void
  onManageAgents?: () => void | Promise<void>
  onOpenHistoryRecords?: () => void
  sectionIds?: readonly string[]
}

export function SessionListOptionsMenu({
  placement = 'sidebar',
  hasAgentFilter = false,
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
  const committedShowConfig = useMemo(() => normalizeAgentSessionShowConfig(rawShowConfig), [rawShowConfig])
  const [pendingShowConfig, setPendingShowConfig] = useState<AgentSessionShowConfig | null>(null)
  const committedShowConfigRef = useRef<AgentSessionShowConfig>(committedShowConfig)
  const latestShowConfigRef = useRef<AgentSessionShowConfig>(committedShowConfig)
  const pendingWriteCountRef = useRef(0)

  committedShowConfigRef.current = committedShowConfig
  if (pendingWriteCountRef.current === 0) {
    latestShowConfigRef.current = committedShowConfig
  }
  const displayShowConfig = pendingShowConfig ?? committedShowConfig

  const updateShowConfig = useCallback(
    (updater: (current: AgentSessionShowConfig) => AgentSessionShowConfig) => {
      const next = updater(latestShowConfigRef.current)
      latestShowConfigRef.current = next
      setPendingShowConfig(next)
      pendingWriteCountRef.current += 1
      let failed = false
      void Promise.resolve(setShowConfig(next))
        .catch(() => {
          failed = true
        })
        .finally(() => {
          pendingWriteCountRef.current = Math.max(0, pendingWriteCountRef.current - 1)
          if (pendingWriteCountRef.current === 0) {
            if (failed) {
              latestShowConfigRef.current = committedShowConfigRef.current
            }
            setPendingShowConfig(null)
          }
        })
    },
    [setShowConfig]
  )

  const language = i18n.language
  const showMenu = useMemo<ConversationListShowMenu | undefined>(() => {
    // Hidden Activities miss language events, so refresh when their language changes.
    void language
    void pluginI18nVersion
    if (placement === 'agent-rail') return undefined
    const suppressedField = getSuppressedShowFieldForDisplayMode(mode)
    const groupedHint = t('agent.session.show.grouped_hint')
    const toggleBuiltin = (field: AgentSessionShowField, checked: boolean) => {
      updateShowConfig((current) => ({
        ...current,
        [field]: checked
      }))
    }
    const builtinOptions = (['agentAvatar', 'time', 'project', 'model'] as const)
      .filter((field) => field !== 'agentAvatar' || !hasAgentFilter)
      .map((field) => ({
        id: field,
        label: t(SESSION_SHOW_FIELD_LABEL_KEYS[field]),
        checked: displayShowConfig[field],
        suppressedByGroup: field === suppressedField,
        suppressedLabel: field === suppressedField ? groupedHint : undefined,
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
        checked: isSessionShowSlotEnabled(displayShowConfig, slotKey, entry.contribution.defaultVisible ?? false),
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
  }, [
    badgeContributions,
    displayShowConfig,
    hasAgentFilter,
    i18n,
    language,
    mode,
    placement,
    pluginI18nVersion,
    t,
    updateShowConfig
  ])

  return (
    <ConversationListOptionsMenu
      sort={placement === 'agent-rail' ? undefined : sort}
      onSortChange={(next) => {
        void setSort(next)
      }}
      filterMenu={placement !== 'agent-rail' && <SessionFilterMenu panel={placement === 'right-panel'} />}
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
