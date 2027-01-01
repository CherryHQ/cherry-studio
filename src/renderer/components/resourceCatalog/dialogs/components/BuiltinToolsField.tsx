import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
import type { BuiltinPluginToolPreference } from '@shared/ai/builtinPluginTools'
import { CLAUDE_TOOL_CATEGORIES, type ClaudeToolCategory } from '@shared/ai/claudecode/toolRegistry'
import { canonicalizeCherryMcpToolName, isAgentMcpToolDisabled } from '@shared/ai/tools/cherryToolIdentity'
import type { AgentType } from '@shared/data/types/agent'

import { getBuiltinToolIcon } from './builtinToolIcons'
import { getAgentBuiltinTools, type LocalBuiltinToolsRuntimeScope } from './builtinTools'
import { CapabilityRow } from './CapabilityList'

const CATEGORY_LABEL_KEYS: Record<ClaudeToolCategory, string> = {
  file: 'library.config.agent.section.tools.category.file',
  shell: 'library.config.agent.section.tools.category.shell',
  search: 'library.config.agent.section.tools.category.search',
  context: 'library.config.agent.section.tools.category.context',
  orchestration: 'library.config.agent.section.tools.category.orchestration',
  media: 'library.config.agent.section.tools.category.media'
}
const CATEGORY_LABEL_FALLBACKS: Record<ClaudeToolCategory, string> = {
  file: 'File',
  shell: 'Shell',
  search: 'Search',
  context: 'Context',
  orchestration: 'Orchestration',
  media: 'Media'
}

function toolIcon(id: string, category?: ClaudeToolCategory) {
  const Icon = getBuiltinToolIcon(id, category)
  return <Icon size={14} strokeWidth={1.6} className="text-muted-foreground" />
}

/** Summary counts matching BuiltinToolsField's visible rows (including group switches) and global prefs. */
export function useAgentBuiltinToolsSummary(
  agentType: AgentType,
  hasKnowledgeScope: boolean,
  disabledTools: readonly string[],
  localRuntime?: LocalBuiltinToolsRuntimeScope
): { enabled: number; total: number } {
  const [browserEnabled] = usePreference('app.browser.agent_control.enabled')
  const [computerUseEnabled] = usePreference('app.computer_use.agent_control.enabled')
  const [genUiEnabled] = usePreference('chat.gen_ui.enabled')
  const hasLocalRuntime = localRuntime != null
  const presetId = localRuntime?.presetId
  const browserControl = localRuntime?.browserControl
  const isCustomProfile = localRuntime?.isCustomProfile
  return useMemo(() => {
    const preferenceAvailable: Record<BuiltinPluginToolPreference, boolean> = {
      'app.browser.agent_control.enabled': browserEnabled !== false,
      'app.computer_use.agent_control.enabled': computerUseEnabled !== false,
      'chat.gen_ui.enabled': genUiEnabled !== false
    }
    const disabled = new Set(disabledTools)
    const tools = getAgentBuiltinTools(
      agentType,
      hasKnowledgeScope,
      hasLocalRuntime ? { presetId, browserControl, isCustomProfile } : undefined
    )
    const enabled = tools.filter(
      (tool) =>
        (tool.preference ? preferenceAvailable[tool.preference] : true) &&
        !disabled.has(tool.id) &&
        !isAgentMcpToolDisabled(tool.id, disabled)
    ).length
    return { enabled, total: tools.length }
  }, [
    agentType,
    hasKnowledgeScope,
    disabledTools,
    hasLocalRuntime,
    presetId,
    browserControl,
    isCustomProfile,
    browserEnabled,
    computerUseEnabled,
    genUiEnabled
  ])
}

/**
 * Built-in tools of an Agent, edited as the opt-out `disabledTools` set (empty = all on):
 * grouped plugin tools first, then runtime-native and built-in plugin tools by category.
 * Approval is governed by the permission mode, not here.
 */
export function BuiltinToolsField({
  agentType,
  disabledTools,
  onDisabledToolsChange,
  hasKnowledgeScope,
  localRuntime
}: {
  agentType: AgentType
  disabledTools: readonly string[]
  onDisabledToolsChange: (disabledTools: string[]) => void
  /** The kb_* tools are only injected once a knowledge base is bound, so they are hidden until then. */
  hasKnowledgeScope: boolean
  localRuntime?: LocalBuiltinToolsRuntimeScope
}) {
  const { t } = useTranslation()
  const [browserEnabled] = usePreference('app.browser.agent_control.enabled')
  const [computerUseEnabled] = usePreference('app.computer_use.agent_control.enabled')
  const [genUiEnabled] = usePreference('chat.gen_ui.enabled')
  const disabled = useMemo(() => new Set(disabledTools), [disabledTools])
  const isDisabled = (id: string) => disabled.has(id) || isAgentMcpToolDisabled(id, disabled)
  const setEnabled = (id: string, enabled: boolean) =>
    onDisabledToolsChange(
      enabled
        ? disabledTools.filter((name) => name !== id && canonicalizeCherryMcpToolName(name) !== id)
        : disabledTools.includes(id)
          ? [...disabledTools]
          : [...disabledTools, id]
    )

  const preferenceAvailable: Record<BuiltinPluginToolPreference, boolean> = {
    'app.browser.agent_control.enabled': browserEnabled !== false,
    'app.computer_use.agent_control.enabled': computerUseEnabled !== false,
    'chat.gen_ui.enabled': genUiEnabled !== false
  }
  const isAvailable = (preference?: BuiltinPluginToolPreference) =>
    preference ? preferenceAvailable[preference] : true

  const hasLocalRuntime = localRuntime != null
  const presetId = localRuntime?.presetId
  const browserControl = localRuntime?.browserControl
  const isCustomProfile = localRuntime?.isCustomProfile
  const tools = useMemo(
    () =>
      getAgentBuiltinTools(
        agentType,
        hasKnowledgeScope,
        hasLocalRuntime ? { presetId, browserControl, isCustomProfile } : undefined
      ),
    [agentType, hasKnowledgeScope, hasLocalRuntime, presetId, browserControl, isCustomProfile]
  )
  const groups = useMemo(() => tools.filter((tool) => tool.kind === 'group'), [tools])
  const sections = useMemo(() => {
    return CLAUDE_TOOL_CATEGORIES.map((category) => ({
      category,
      label: t(CATEGORY_LABEL_KEYS[category], CATEGORY_LABEL_FALLBACKS[category]),
      items: tools
        .filter((tool) => tool.kind !== 'group' && tool.category === category)
        .map((tool) => ({
          tool,
          id: tool.id,
          name: t(tool.labelKey, tool.labelFallback ?? tool.id),
          description: t(tool.descriptionKey, tool.descriptionFallback ?? ''),
          icon: toolIcon(tool.id, tool.category)
        }))
    })).filter((section) => section.items.length > 0)
  }, [tools, t])

  return (
    <div className="flex min-w-0 flex-col gap-5">
      {groups.map((group) => {
        const available = isAvailable(group.preference)
        const settingsPath = group.settingsPath
        return (
          <div key={group.id} className="flex min-w-0 flex-col gap-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-muted-foreground">
                {t(group.groupTitleKey ?? group.labelKey)}
              </span>
              {settingsPath ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 min-h-0 px-2 text-xs font-normal text-muted-foreground hover:text-foreground"
                  onClick={() => openSettingsTab(settingsPath)}>
                  {t('settings.title')}
                </Button>
              ) : null}
            </div>
            <CapabilityRow
              item={{
                id: group.id,
                name: t(group.labelKey, group.labelFallback ?? group.id),
                description: t(group.descriptionKey, group.descriptionFallback ?? ''),
                icon: toolIcon(group.id),
                pickable: available,
                badge: available ? undefined : t('library.config.tools.inactive_badge')
              }}
              checked={available && !isDisabled(group.id)}
              onToggle={(enabled) => setEnabled(group.id, enabled)}
            />
          </div>
        )
      })}
      {sections.map((section) => (
        <div key={section.category} className="flex min-w-0 flex-col gap-2">
          <span className="text-xs font-medium text-muted-foreground">{section.label}</span>
          <div className="flex min-w-0 flex-col gap-1.5">
            {section.items.map(({ tool, ...item }) => {
              const available = isAvailable(tool.preference)
              return (
                <CapabilityRow
                  key={item.id}
                  item={{
                    ...item,
                    pickable: available,
                    badge: available ? undefined : t('library.config.tools.inactive_badge')
                  }}
                  checked={available && !isDisabled(item.id)}
                  onToggle={(enabled) => setEnabled(item.id, enabled)}
                />
              )
            })}
          </div>
        </div>
      ))}
    </div>
  )
}
