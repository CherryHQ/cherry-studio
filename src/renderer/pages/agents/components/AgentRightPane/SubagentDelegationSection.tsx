import { ChevronDown, Star, X } from 'lucide-react'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Badge,
  Button,
  Checkbox,
  PortalContainerProvider,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { renderAgentEntityIcon } from '@renderer/components/chat/resourceList/base'
import { LocalAgentModelSelector } from '@renderer/components/LocalAgentModelSelector'
import { ModelSelector } from '@renderer/components/ModelSelector'
import { useAgents } from '@renderer/hooks/agent/useAgent'
import { useLocalAgentModelCatalog } from '@renderer/hooks/agent/useLocalAgentModelCatalog'
import {
  resolveSessionLocalModelSelection,
  useLocalAgentModelSelection
} from '@renderer/hooks/agent/useLocalAgentModelSelection'
import { useModelById } from '@renderer/hooks/useModel'
import { useProviderById } from '@renderer/hooks/useProvider'
import {
  type AgentSubagentDelegation,
  type AgentSubagentMember,
  normalizeSubagentDelegation
} from '@shared/ai/agentSubagentDelegation'
import {
  type LocalAgentConfiguration,
  type LocalAgentModelSelection,
  localAgentModelConfig
} from '@shared/ai/localAgent'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import { getLocalAgentPreset } from '@shared/data/presets/localAgents'
import { isUniqueModelId, type Model, type UniqueModelId } from '@shared/data/types/model'
import type { ReasoningEffortOption } from '@shared/types/aiSdk'

interface SubagentDelegationSectionProps {
  value: AgentSubagentDelegation | undefined
  onChange: (next: AgentSubagentDelegation | undefined) => void
  excludeAgentId?: string
  primaryPresetId?: string
  disabled?: boolean
  portalContainer?: HTMLElement | null
}

const SUBAGENT_REASONING_EFFORT_OPTIONS: readonly {
  value: ReasoningEffortOption
  labelKey:
    | 'assistants.settings.reasoning_effort.default'
    | 'assistants.settings.reasoning_effort.off'
    | 'assistants.settings.reasoning_effort.minimal'
    | 'assistants.settings.reasoning_effort.low'
    | 'assistants.settings.reasoning_effort.medium'
    | 'assistants.settings.reasoning_effort.high'
    | 'assistants.settings.reasoning_effort.xhigh'
    | 'assistants.settings.reasoning_effort.max'
}[] = [
  { value: 'default', labelKey: 'assistants.settings.reasoning_effort.default' },
  { value: 'none', labelKey: 'assistants.settings.reasoning_effort.off' },
  { value: 'minimal', labelKey: 'assistants.settings.reasoning_effort.minimal' },
  { value: 'low', labelKey: 'assistants.settings.reasoning_effort.low' },
  { value: 'medium', labelKey: 'assistants.settings.reasoning_effort.medium' },
  { value: 'high', labelKey: 'assistants.settings.reasoning_effort.high' },
  { value: 'xhigh', labelKey: 'assistants.settings.reasoning_effort.xhigh' },
  { value: 'max', labelKey: 'assistants.settings.reasoning_effort.max' }
]

function SubagentLocalModelPicker({
  agent,
  value,
  disabled,
  portalContainer,
  onChange
}: {
  agent: AgentEntity
  value: LocalAgentModelSelection | undefined
  disabled: boolean
  portalContainer?: HTMLElement | null
  onChange: (next: LocalAgentModelSelection | undefined) => void
}) {
  const { t } = useTranslation()
  const [catalogEnabled, setCatalogEnabled] = useState(false)
  const effectiveConfig = useMemo<LocalAgentConfiguration | undefined>(() => {
    if (!agent.localRuntime) return undefined
    if (!value) {
      return {
        ...agent.localRuntime,
        nativeModel: undefined,
        sourceModelId: undefined,
        sourceModelViaGateway: undefined
      }
    }
    return {
      ...agent.localRuntime,
      ...localAgentModelConfig(value)
    }
  }, [agent.localRuntime, value])

  const catalog = useLocalAgentModelCatalog(agent.id, effectiveConfig, catalogEnabled, agent)
  const selection = useLocalAgentModelSelection(effectiveConfig, catalog.catalog?.models ?? [], undefined, {
    scope: 'session'
  })
  const selectedOption = selection.value ? selection.models.find((option) => option.id === selection.value) : undefined
  const displayLabel = !value
    ? t('library.config.agent.subagents.model_default')
    : selectedOption
      ? selectedOption.group
        ? `${selectedOption.group} / ${selectedOption.name}`
        : selectedOption.name
      : value.kind === 'native' || value.kind === 'cherry'
        ? value.modelId
        : t('library.config.agent.subagents.model_default')

  const handleSelect = async (nextId?: string) => {
    onChange(resolveSessionLocalModelSelection(effectiveConfig?.presetId, nextId))
    return true
  }

  const selector = (
    <LocalAgentModelSelector
      models={selection.models}
      presetId={effectiveConfig?.presetId}
      sourceRestrictions={selection.sourceRestrictions}
      followCliLabel={selection.followCliLabel}
      value={selection.value}
      disabled={disabled}
      loading={catalog.loading || selection.gatewayLoading}
      loaded={Boolean(catalog.freshCatalog || catalog.catalog?.models.length)}
      error={catalog.error}
      footer={
        selection.sourceRestrictions?.gateway ? (
          <p className="text-muted-foreground">{selection.sourceRestrictions.gateway}</p>
        ) : undefined
      }
      onLoad={() => {
        setCatalogEnabled(true)
        return catalog.refresh().catch(() => {})
      }}
      onSelect={handleSelect}
      trigger={
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={disabled}
          aria-label={t('library.config.agent.subagents.model_aria', { name: agent.name })}
          className="h-8 w-full justify-between px-2.5 font-normal text-xs">
          <span className={cn('truncate', !value && 'text-muted-foreground')}>{displayLabel}</span>
          <ChevronDown className="lucide-custom ml-1 size-3.5 shrink-0 text-muted-foreground" />
        </Button>
      }
    />
  )

  return portalContainer ? (
    <PortalContainerProvider container={portalContainer}>{selector}</PortalContainerProvider>
  ) : (
    selector
  )
}

function SubagentBuiltinModelPicker({
  agent,
  value,
  disabled,
  portalContainer,
  onChange
}: {
  agent: AgentEntity
  value: UniqueModelId | undefined
  disabled: boolean
  portalContainer?: HTMLElement | null
  onChange: (next: UniqueModelId | undefined) => void
}) {
  const { t } = useTranslation()
  const { model } = useModelById(value ?? null)
  const { provider } = useProviderById(model?.providerId ?? '')
  const displayLabel = model
    ? provider?.name
      ? `${provider.name} / ${model.name}`
      : model.name
    : (value ?? t('library.config.agent.subagents.model_default'))

  const handleSelect = (selected: UniqueModelId | Model | undefined) => {
    const nextId = typeof selected === 'string' ? selected : selected?.id
    onChange(nextId && isUniqueModelId(nextId) ? nextId : undefined)
  }

  return (
    <div className="flex min-w-0 items-center gap-1">
      <ModelSelector
        multiple={false}
        includeAgentOnlyModels
        selectionType="id"
        value={value}
        portalContainer={portalContainer}
        onSelect={handleSelect}
        trigger={
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled}
            aria-label={t('library.config.agent.subagents.model_aria', { name: agent.name })}
            className="h-8 min-w-0 flex-1 justify-between px-2.5 font-normal text-xs">
            <span className={cn('truncate', !value && 'text-muted-foreground')}>{displayLabel}</span>
            <ChevronDown className="lucide-custom ml-1 size-3.5 shrink-0 text-muted-foreground" />
          </Button>
        }
      />
      {value ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={disabled}
          aria-label={t('common.clear')}
          onClick={() => onChange(undefined)}
          className="h-8 w-8 shrink-0 px-0 text-muted-foreground">
          <X className="size-3.5" />
        </Button>
      ) : null}
    </div>
  )
}

/**
 * Selector for configuring a session's delegated subagents (both local CLIs and
 * built-in Cherry Agents), with per-member provider/model/reasoning-effort and
 * a default subagent.
 */
export function SubagentDelegationSection({
  value,
  onChange,
  excludeAgentId,
  primaryPresetId,
  disabled = false,
  portalContainer
}: SubagentDelegationSectionProps) {
  const { t } = useTranslation()
  const { agents } = useAgents({ includeDisabledLocal: true })

  const normalized = useMemo(() => normalizeSubagentDelegation(value, excludeAgentId), [value, excludeAgentId])
  const selectedById = useMemo(
    () => new Map((normalized?.members ?? []).map((member) => [member.agentId, member])),
    [normalized]
  )

  const candidates = useMemo(() => {
    const byId = new Map(agents.map((agent) => [agent.id, agent]))
    const rows: Array<{ id: string; agent?: AgentEntity; unavailable: boolean }> = []
    for (const agent of agents) {
      if (agent.id === excludeAgentId) continue
      const isDisabledLocal = agent.type === 'local' && !agent.localRuntime?.enabled
      if (isDisabledLocal && !selectedById.has(agent.id)) continue
      rows.push({ id: agent.id, agent, unavailable: isDisabledLocal })
    }
    for (const memberId of selectedById.keys()) {
      if (memberId === excludeAgentId || byId.has(memberId)) continue
      rows.push({ id: memberId, unavailable: true })
    }
    return rows
  }, [agents, excludeAgentId, selectedById])

  const sessionMcpUnsupported = getLocalAgentPreset(primaryPresetId)?.sessionMcp === 'unsupported'

  const updateDelegation = (members: AgentSubagentMember[], defaultAgentId: string | undefined) => {
    onChange(normalizeSubagentDelegation({ members, defaultAgentId }, excludeAgentId))
  }

  const updateMember = (agentId: string, patch: Partial<AgentSubagentMember>) => {
    const current = normalized?.members ?? []
    updateDelegation(
      current.map((member) => (member.agentId === agentId ? { ...member, ...patch } : member)),
      normalized?.defaultAgentId
    )
  }

  const toggleMember = (agentId: string, checked: boolean) => {
    const current = normalized?.members ?? []
    if (checked) {
      if (current.some((member) => member.agentId === agentId)) return
      updateDelegation([...current, { agentId }], normalized?.defaultAgentId)
    } else {
      const nextMembers = current.filter((member) => member.agentId !== agentId)
      const nextDefault = normalized?.defaultAgentId === agentId ? undefined : normalized?.defaultAgentId
      updateDelegation(nextMembers, nextDefault)
    }
  }

  const toggleDefault = (agentId: string) => {
    const current = normalized?.members ?? []
    const nextDefault = normalized?.defaultAgentId === agentId ? undefined : agentId
    updateDelegation(current, nextDefault)
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="space-y-1">
        <p className="text-muted-foreground text-xs leading-relaxed">
          {t('library.config.agent.subagents.description')}
        </p>
        {sessionMcpUnsupported ? (
          <p
            role="alert"
            className="rounded-lg border border-warning-border bg-warning-subtle px-3 py-2 text-warning-subtle-foreground text-xs">
            {t('library.config.agent.subagents.mcp_unsupported')}
          </p>
        ) : null}
      </div>

      {candidates.length === 0 ? (
        <div className="rounded-xl border border-border-subtle px-4 py-6 text-center text-muted-foreground text-xs">
          {t('library.config.agent.subagents.empty')}
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {candidates.map(({ id: candidateId, agent, unavailable }) => {
            const member = selectedById.get(candidateId)
            const checked = Boolean(member)
            const isDefault = normalized?.defaultAgentId === candidateId
            const displayName = agent?.name ?? candidateId
            const kindLabel = agent
              ? agent.type === 'local'
                ? t('local_agents.badge')
                : t('library.config.agent.subagents.kind_builtin')
              : undefined

            return (
              <div
                key={candidateId}
                className={cn(
                  'flex flex-col gap-2 rounded-xl border px-3 py-2.5 transition-colors',
                  checked ? 'border-border bg-background' : 'border-border-subtle bg-transparent',
                  unavailable && 'opacity-75'
                )}>
                <div className="flex items-center gap-2.5">
                  <Checkbox
                    id={`subagent-${candidateId}`}
                    checked={checked}
                    disabled={disabled}
                    onCheckedChange={(state) => toggleMember(candidateId, state === true)}
                  />
                  <label
                    htmlFor={`subagent-${candidateId}`}
                    className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                    {agent ? (
                      <span className="flex shrink-0 items-center" aria-hidden="true">
                        {renderAgentEntityIcon('emoji', agent, null, 20)}
                      </span>
                    ) : null}
                    <span className="min-w-0 truncate font-medium text-foreground text-sm">{displayName}</span>
                    {kindLabel ? (
                      <Badge variant="outline" className="shrink-0 text-[11px]">
                        {kindLabel}
                      </Badge>
                    ) : null}
                    {unavailable ? (
                      <Badge variant="outline" className="shrink-0 text-[11px] text-muted-foreground">
                        {t('common.disabled')}
                      </Badge>
                    ) : null}
                  </label>
                  {checked && !unavailable ? (
                    <Button
                      type="button"
                      size="sm"
                      variant={isDefault ? 'secondary' : 'ghost'}
                      disabled={disabled}
                      onClick={() => toggleDefault(candidateId)}
                      className="h-7 gap-1 px-2 text-xs">
                      <Star className={cn('size-3', isDefault && 'fill-current')} />
                      {isDefault
                        ? t('library.config.agent.subagents.default_badge')
                        : t('library.config.agent.subagents.set_default')}
                    </Button>
                  ) : null}
                </div>
                {checked && agent && !unavailable ? (
                  <div className="flex flex-col gap-2 pl-6">
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_128px]">
                      {agent.type === 'local' ? (
                        <SubagentLocalModelPicker
                          agent={agent}
                          value={member?.localModel}
                          disabled={disabled}
                          portalContainer={portalContainer}
                          onChange={(localModel) => updateMember(agent.id, { localModel })}
                        />
                      ) : (
                        <SubagentBuiltinModelPicker
                          agent={agent}
                          value={member?.model}
                          disabled={disabled}
                          portalContainer={portalContainer}
                          onChange={(model) => updateMember(agent.id, { model })}
                        />
                      )}
                      <Select
                        value={member?.reasoningEffort ?? 'default'}
                        disabled={disabled}
                        onValueChange={(next) =>
                          updateMember(agent.id, {
                            reasoningEffort: next === 'default' ? undefined : (next as ReasoningEffortOption)
                          })
                        }>
                        <SelectTrigger
                          aria-label={t('library.config.agent.subagents.effort_aria', { name: agent.name })}
                          className="h-8 text-xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent portalContainer={portalContainer}>
                          {SUBAGENT_REASONING_EFFORT_OPTIONS.map((effort) => (
                            <SelectItem key={effort.value} value={effort.value}>
                              {t(effort.labelKey)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                ) : null}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
