import { ChevronDown, Loader2 } from 'lucide-react'
import { type ComponentProps, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { LocalAgentModelAvatar } from '@renderer/components/localAgent/LocalAgentModelAvatar'
import { LocalAgentModelSelector } from '@renderer/components/LocalAgentModelSelector'
import { ReasoningEffortControl } from '@renderer/components/ModelSpeedControl'
import { useLocalAgentModelCatalog } from '@renderer/hooks/agent/useLocalAgentModelCatalog'
import { useLocalAgentModelSelection } from '@renderer/hooks/agent/useLocalAgentModelSelection'
import { ipcApi } from '@renderer/ipc'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import { toast } from '@renderer/services/toast'
import { getErrorMessage } from '@renderer/utils/error'
import { cn } from '@renderer/utils/style'
import {
  getLocalRuntimeCapabilities,
  isAcpLocalAgentProtocol,
  isCustomLocalAgent,
  type LocalAgentSessionInfo,
  type LocalAgentSessionView
} from '@shared/ai/localAgent'
import { formatLocalAgentGatewayModelAlias } from '@shared/ai/localAgentModel'
import type { AgentEntity } from '@shared/data/types/agent'
import { parseUniqueModelId } from '@shared/data/types/model'

import {
  COMPOSER_BELOW_SELECTOR_BUTTON_CLASS,
  COMPOSER_ICON_ONLY_LABEL_CLASS,
  COMPOSER_ICON_ONLY_SELECTOR_BUTTON_CLASS,
  COMPOSER_SELECTOR_BUTTON_CLASS
} from '../shared/ComposerControlScaffolding'
import { type LocalAgentThoughtControlConfig, useLocalAgentThoughtControl } from './LocalAgentThoughtControl'

type LocalAgentModelControlProps = {
  agent: AgentEntity
  info?: LocalAgentSessionInfo | null
  cachedInfo?: LocalAgentSessionInfo
  connecting?: boolean
  sessionId?: string
  disabled: boolean
  side: 'top' | 'bottom'
  align?: 'start' | 'center' | 'end'
  compact?: boolean
  iconOnly?: boolean
  thoughtControl?: LocalAgentThoughtControlConfig
} & Pick<LocalAgentSessionView, 'providerId' | 'presetId'>
export function LocalAgentModelControl({
  agent,
  info,
  cachedInfo,
  connecting,
  providerId,
  presetId: sessionPresetId,
  sessionId,
  disabled,
  side,
  align = 'start',
  compact = false,
  iconOnly = false,
  thoughtControl
}: LocalAgentModelControlProps) {
  const { t } = useTranslation()
  const [saving, setSaving] = useState(false)
  const thoughtState = useLocalAgentThoughtControl(thoughtControl)
  const separateProvider = !!providerId && providerId !== agent.localRuntime?.providerId
  const config = separateProvider ? undefined : agent.localRuntime
  const presetId = providerId ? sessionPresetId : config?.presetId
  const { catalog, freshCatalog, loading, refreshError, refresh } = useLocalAgentModelCatalog(
    config?.presetId ?? agent.id,
    config,
    false,
    agent
  )
  const effectiveInfo = info ?? cachedInfo ?? null
  const capabilities = getLocalRuntimeCapabilities(presetId)
  const defersCatalog = isAcpLocalAgentProtocol(presetId)
  const hideCurrentOnly = capabilities.modelPicker?.hideWhenCurrentOnly === true
  const ignoreLiveModels = capabilities.modelPicker?.ignoreLiveModelsInCatalogPicker === true
  const status = effectiveInfo?.modelSelection
  const catalogModels = (freshCatalog ?? catalog)?.models ?? []
  const awaitingSession =
    (defersCatalog || (separateProvider && !effectiveInfo)) && !!sessionId && !status && catalogModels.length === 0
  const sessionPicker =
    !!effectiveInfo &&
    !!status &&
    (separateProvider || (defersCatalog && !(hideCurrentOnly && status === 'current-only')))
  const awaitingModelOptions = awaitingSession && (connecting === true || !!effectiveInfo)
  const liveModels = ignoreLiveModels ? undefined : effectiveInfo?.models
  let nativeModels = sessionPicker ? effectiveInfo.models : awaitingSession ? [] : catalogModels
  if (!awaitingSession && !sessionPicker && liveModels?.length) {
    const catalogById = new Map(catalogModels.map((model) => [model.id, model]))
    nativeModels = liveModels.map((model) => {
      const entry = catalogById.get(model.id)
      return entry ? { ...entry, ...model, registryModel: entry.registryModel ?? model.registryModel } : model
    })
  }
  const selection = useLocalAgentModelSelection(
    config,
    nativeModels,
    sessionPicker ? effectiveInfo.activeModel?.id : undefined,
    { bindingScoped: isCustomLocalAgent(agent), profileEnv: agent.configuration?.env_vars }
  )
  const sourceModel =
    config?.sourceModelViaGateway && config.sourceModelId ? parseUniqueModelId(config.sourceModelId) : undefined
  const gatewayOption = sourceModel && selection.models.find(({ id }) => id === selection.value)
  const gatewayAlias = sourceModel
    ? formatLocalAgentGatewayModelAlias(
        presetId,
        sourceModel.providerId,
        gatewayOption?.apiModelId ?? sourceModel.modelId
      )
    : undefined
  const models = selection.models.filter(
    ({ id, source }) => source === 'gateway' || (!awaitingSession && id !== gatewayAlias)
  )
  const activeModel = sessionPicker || separateProvider ? effectiveInfo?.activeModel : undefined
  const activeGateway =
    config?.sourceModelViaGateway &&
    config.sourceModelId &&
    (!activeModel || !gatewayAlias || activeModel.id === gatewayAlias)
  const value = sessionPicker && !activeGateway && !selection.activeGatewayModel ? activeModel?.id : selection.value
  const followCliLabel = sessionPicker || awaitingSession ? undefined : selection.followCliLabel
  const selectedModel = models.find(({ id }) => id === value)
  const label = selectedModel?.name || activeModel?.name || value || followCliLabel || t('button.select_model')
  const nativeRestriction = awaitingSession
    ? t(awaitingModelOptions ? 'common.loading' : 'local_agents.session_model.connect')
    : sessionPicker
      ? status === 'selectable'
        ? undefined
        : status === 'current-only'
          ? t('local_agents.session_model.current_only')
          : status === 'sign-in-required'
            ? t('local_agents.sign_in_required')
            : status === 'empty'
              ? t('local_agents.models_unavailable')
              : t('local_agents.session_model.unsupported')
      : separateProvider
        ? t('local_agents.session_model.current_only')
        : selection.sourceRestrictions?.native
  const footer = nativeRestriction ?? (effectiveInfo?.resume === false ? t('local_agents.no_resume') : undefined)

  async function selectModel(modelId?: string) {
    if (disabled || saving) return false
    setSaving(true)
    try {
      if (sessionPicker && !activeGateway && models.find(({ id }) => id === modelId)?.source !== 'gateway') {
        if (!sessionId || !modelId || status !== 'selectable') return false
        await ipcApi.request('ai.local_agents.select_session_model', { sessionId, modelId })
        return true
      }
      return !!config && !!(await selection.select(agent, modelId))
    } catch (error) {
      toast.error(getErrorMessage(error))
      return false
    } finally {
      setSaving(false)
    }
  }

  if (!agent.localRuntime) return null
  return (
    <div className="inline-flex min-w-0 shrink-0 items-center gap-0.5">
      <LocalAgentModelSelector
        models={models}
        presetId={presetId}
        sourceRestrictions={{ ...selection.sourceRestrictions, native: nativeRestriction }}
        followCliLabel={followCliLabel}
        value={awaitingSession && !selectedModel ? undefined : value}
        disabled={disabled || saving}
        loading={awaitingSession ? awaitingModelOptions : !sessionPicker && loading}
        loaded={
          separateProvider ||
          awaitingSession ||
          sessionPicker ||
          !!freshCatalog ||
          !!liveModels?.some((model) => model.registryModel)
        }
        error={sessionPicker || awaitingSession ? undefined : refreshError}
        onOpenSettings={() => openRoute('/settings/local-agents', { id: agent.localRuntime?.presetId ?? agent.id })}
        side={side}
        align={align}
        onLoad={() => refresh().catch(() => {})}
        onSelect={selectModel}
        footer={footer && <p className="text-xs text-muted-foreground">{footer}</p>}
        trigger={
          <ModelControlButton
            model={selectedModel ?? (value ? { id: value, name: label } : undefined)}
            presetId={presetId}
            label={label}
            saving={saving}
            disabled={disabled || saving}
            side={side}
            compact={compact}
            iconOnly={iconOnly}
          />
        }
      />
      {thoughtState && !iconOnly ? (
        <ReasoningEffortControl
          options={thoughtState.options}
          currentValue={thoughtState.currentValue}
          disabled={thoughtState.disabled}
          readOnlyNotice={thoughtState.readOnlyNotice}
          side={side}
          align={align}
          compact={compact}
          onChange={thoughtState.onChange}
        />
      ) : null}
    </div>
  )
}

function ModelControlButton({
  model,
  presetId,
  label,
  saving,
  disabled,
  side,
  compact,
  iconOnly,
  className,
  ...buttonProps
}: ComponentProps<typeof Button> & {
  model?: ComponentProps<typeof LocalAgentModelAvatar>['model']
  presetId?: string
  label: string
  saving: boolean
  disabled: boolean
  side: 'top' | 'bottom'
  compact: boolean
  iconOnly: boolean
}) {
  const { t } = useTranslation()
  return (
    <Button
      {...buttonProps}
      variant="ghost"
      size="sm"
      disabled={disabled}
      aria-label={t('button.select_model')}
      data-composer-model-picker={compact || undefined}
      title={compact || iconOnly ? label : undefined}
      className={cn(
        compact
          ? 'h-7 shrink-0 gap-1.5 rounded-md px-1.5 text-xs text-muted-foreground hover:text-foreground focus-visible:text-foreground'
          : side === 'bottom'
            ? COMPOSER_BELOW_SELECTOR_BUTTON_CLASS
            : COMPOSER_SELECTOR_BUTTON_CLASS,
        iconOnly && COMPOSER_ICON_ONLY_SELECTOR_BUTTON_CLASS,
        className
      )}>
      {saving ? (
        <Loader2 className="size-4 animate-spin" />
      ) : (
        <LocalAgentModelAvatar model={model} presetId={presetId} size={20} />
      )}
      <span
        title={compact ? undefined : label}
        className={cn(
          'max-w-40 truncate text-xs',
          compact && 'group-data-[composer-model-icon-only]/composer:sr-only',
          iconOnly && COMPOSER_ICON_ONLY_LABEL_CLASS
        )}>
        {label}
      </span>
      {!compact && !iconOnly && <ChevronDown size={14} aria-hidden className="text-muted-foreground" />}
    </Button>
  )
}
