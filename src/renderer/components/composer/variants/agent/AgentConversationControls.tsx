import { ArrowLeftRight, Bot, ChevronDown, CircleSlash, Sparkles, TriangleAlert, X } from 'lucide-react'
import React, { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, NormalTooltip, Tooltip } from '@cherrystudio/ui'
import ModelAvatar from '@renderer/components/Avatar/ModelAvatar'
import { useProfilePaneToggle } from '@renderer/components/chat/panes/profile'
import { CherryCloudModelSelector as ModelSelector } from '@renderer/components/cherryCloud/CherryCloudModelSelector'
import { type ModelSelectorAlign, type ModelSelectorFilter } from '@renderer/components/ModelSelector'
import { ModelSpeedControl, type ModelSpeedControlProps } from '@renderer/components/ModelSpeedControl'
import { OpenTargetButton } from '@renderer/components/OpenTarget'
import { type ResourceEditDialogTarget } from '@renderer/components/resourceCatalog/dialogs/edit'
import { AgentSelector } from '@renderer/components/resourceCatalog/selectors'
import { WorkspaceIcon } from '@renderer/components/resourceCatalog/WorkspaceIcon'
import { WorkspaceSelector } from '@renderer/components/resourceCatalog/WorkspaceSelector'
import { useProviderDisplayName } from '@renderer/hooks/useProvider'
import { getProviderDisplayNameById } from '@renderer/utils/naming'
import { cn } from '@renderer/utils/style'
import type { LocalAgentSessionView } from '@shared/ai/localAgent'
import type { AgentWorkspaceEntity } from '@shared/data/api/schemas/agentWorkspaces'
import type { AgentEntity } from '@shared/data/types/agent'
import type { Model } from '@shared/data/types/model'

import {
  COMPOSER_BELOW_SELECTOR_BUTTON_CLASS,
  COMPOSER_ICON_ONLY_LABEL_CLASS,
  COMPOSER_ICON_ONLY_SELECTOR_BUTTON_CLASS,
  COMPOSER_SELECTOR_BUTTON_CLASS,
  COMPOSER_TOP_BAR_SHRINK_CLASS
} from '../shared/ComposerControlScaffolding'
import { AgentLabel } from './AgentLabel'
import { LocalAgentModelControl } from './LocalAgentModelControl'
import type { LocalAgentThoughtControlConfig } from './LocalAgentThoughtControl'

const ResourceEditDialogHost = React.lazy(() =>
  import('@renderer/components/resourceCatalog/dialogs/edit').then((module) => ({
    default: module.ResourceEditDialogHost
  }))
)

export type AgentConversationWorkspace = Pick<AgentWorkspaceEntity, 'type'> &
  Partial<Pick<AgentWorkspaceEntity, 'id' | 'name' | 'path' | 'icon'>>

const COMPOSER_COMPACT_MODEL_BUTTON_CLASS =
  'h-7 shrink-0 gap-1.5 rounded-md px-1.5 text-xs text-muted-foreground hover:text-foreground focus-visible:text-foreground'

export interface AgentConversationControlsProps {
  agent?: AgentEntity
  model?: Model
  localView?: LocalAgentSessionView
  localSessionId?: string
  workspace?: AgentConversationWorkspace | null
  workspaceId?: string | null
  workspaceChanging?: boolean
  workspaceWarning?: string
  selectAgentLabel: string
  selectModelLabel: string
  selectWorkspaceLabel: string
  agentChanging?: boolean
  agentDisabled?: boolean
  shouldAutoSelectCreatedAgent: boolean
  side: 'top' | 'bottom'
  iconOnly?: boolean
  agentNameRef?: React.Ref<HTMLSpanElement>
  showModelControl?: boolean
  agentTriggerMode: 'profile' | 'selector' | 'edit' | 'hidden'
  canChangeModel: boolean
  onAgentChange: (agentId: string | null) => void | Promise<void>
  onModelSelect: (model: Model | undefined) => void
  onWorkspaceChange?: (workspaceId: string | null) => void | Promise<void>
  modelFilter?: ModelSelectorFilter
  onAgentDialogCloseAutoFocus?: () => void
  hideWorkspace?: boolean
}

function AgentControl({
  agent,
  selectAgentLabel,
  agentChanging,
  agentDisabled,
  shouldAutoSelectCreatedAgent,
  side,
  iconOnly = false,
  agentTriggerMode,
  agentNameRef,
  onAgentDialogCloseAutoFocus,
  onAgentChange
}: Pick<
  AgentConversationControlsProps,
  | 'agent'
  | 'selectAgentLabel'
  | 'agentChanging'
  | 'agentDisabled'
  | 'shouldAutoSelectCreatedAgent'
  | 'side'
  | 'iconOnly'
  | 'agentTriggerMode'
  | 'agentNameRef'
  | 'onAgentDialogCloseAutoFocus'
  | 'onAgentChange'
>) {
  const { t } = useTranslation()
  const profile = useProfilePaneToggle()
  const baseTriggerClassName = side === 'bottom' ? COMPOSER_BELOW_SELECTOR_BUTTON_CLASS : COMPOSER_SELECTOR_BUTTON_CLASS
  // `side` is where menus open: the top bar's open downward.
  const triggerClassName = cn(
    baseTriggerClassName,
    iconOnly ? COMPOSER_ICON_ONLY_SELECTOR_BUTTON_CLASS : side === 'bottom' && COMPOSER_TOP_BAR_SHRINK_CLASS
  )
  const labelClassName = cn('truncate', iconOnly && COMPOSER_ICON_ONLY_LABEL_CLASS)
  const [agentEditDialogTarget, setAgentEditDialogTarget] = useState<ResourceEditDialogTarget | null>(null)

  const usesProfileToggle = agentTriggerMode === 'profile' && Boolean(profile)
  const isDisabled = Boolean(
    agentTriggerMode === 'profile' ? !agent : agentChanging || agentDisabled || (agentTriggerMode === 'edit' && !agent)
  )

  const agentTrigger = (
    <Button
      variant="ghost"
      size="sm"
      className={cn(
        triggerClassName,
        usesProfileToggle && 'aria-pressed:bg-secondary aria-pressed:text-secondary-foreground',
        agentTriggerMode !== 'profile' &&
          agentDisabled &&
          'disabled:pointer-events-auto disabled:cursor-not-allowed disabled:hover:bg-transparent'
      )}
      disabled={isDisabled}
      aria-pressed={usesProfileToggle ? profile?.active : undefined}
      onClick={
        usesProfileToggle
          ? profile?.toggle
          : (agentTriggerMode === 'edit' || agentTriggerMode === 'profile') && agent
            ? () => setAgentEditDialogTarget({ kind: 'agent', id: agent.id })
            : undefined
      }>
      {agent ? (
        <AgentLabel
          agent={agent}
          avatarSize={20}
          iconOnly={iconOnly}
          nameRef={agentNameRef}
          classNames={{
            name: 'max-w-40 text-xs',
            container: 'gap-1.5'
          }}
        />
      ) : (
        <>
          {iconOnly ? <Bot size={20} aria-hidden /> : null}
          <span className={cn('max-w-40 text-muted-foreground', labelClassName)}>{selectAgentLabel}</span>
        </>
      )}
      {agentTriggerMode === 'selector' ? (
        <ChevronDown size={14} aria-hidden className={cn('text-muted-foreground', iconOnly && 'hidden')} />
      ) : null}
    </Button>
  )

  if (agentTriggerMode !== 'selector') {
    const wrappedTrigger =
      agentTriggerMode === 'profile' && usesProfileToggle && agent && !iconOnly ? (
        <Tooltip content={t('chat.profile_pane.open', { name: agent.name })} asChild>
          {agentTrigger}
        </Tooltip>
      ) : (
        agentTrigger
      )

    return (
      <>
        {agentTriggerMode === 'edit' || agentTriggerMode === 'profile' ? wrappedTrigger : null}
        {agentEditDialogTarget ? (
          <React.Suspense fallback={null}>
            <ResourceEditDialogHost
              target={agentEditDialogTarget}
              onOpenChange={(open) => {
                if (!open) {
                  setAgentEditDialogTarget(null)
                  onAgentDialogCloseAutoFocus?.()
                }
              }}
            />
          </React.Suspense>
        ) : null}
      </>
    )
  }

  return (
    <AgentSelector
      value={agent?.id ?? null}
      onChange={onAgentChange}
      autoSelectOnCreate={shouldAutoSelectCreatedAgent}
      side={side}
      align="start"
      mountStrategy="lazy-keep"
      onDialogCloseAutoFocus={onAgentDialogCloseAutoFocus}
      trigger={agentTrigger}
    />
  )
}

function ModelControl({
  model,
  selectModelLabel,
  canChangeModel,
  side,
  align = 'start',
  compact = false,
  iconOnly = false,
  onModelSelect,
  modelFilter,
  speedControl
}: Pick<
  AgentConversationControlsProps,
  'model' | 'selectModelLabel' | 'canChangeModel' | 'side' | 'iconOnly' | 'onModelSelect' | 'modelFilter'
> & {
  align?: ModelSelectorAlign
  compact?: boolean
  speedControl?: Omit<ModelSpeedControlProps, 'side'>
}) {
  const baseTriggerClassName = compact
    ? COMPOSER_COMPACT_MODEL_BUTTON_CLASS
    : side === 'bottom'
      ? COMPOSER_BELOW_SELECTOR_BUTTON_CLASS
      : COMPOSER_SELECTOR_BUTTON_CLASS
  const triggerClassName = cn(
    baseTriggerClassName,
    iconOnly && model
      ? COMPOSER_ICON_ONLY_SELECTOR_BUTTON_CLASS
      : !compact && side === 'bottom' && COMPOSER_TOP_BAR_SHRINK_CLASS
  )
  const labelClassName = cn(
    compact ? 'max-w-40 truncate group-data-[composer-model-icon-only]/composer:sr-only' : 'max-w-52 truncate',
    iconOnly && model && COMPOSER_ICON_ONLY_LABEL_CLASS
  )
  const loadedProviderName = useProviderDisplayName(model?.providerId)
  const providerName = model ? loadedProviderName || getProviderDisplayNameById(model.providerId) : undefined
  const modelLabel = model ? `${model.name} | ${providerName}` : selectModelLabel
  const modelDisplayLabel = model ? (compact ? model.name : modelLabel) : selectModelLabel
  const avatarSize = 20
  const trigger = (
    <Button
      variant="ghost"
      size="sm"
      className={triggerClassName}
      disabled={!canChangeModel}
      data-composer-model-picker={compact || undefined}
      title={compact ? modelLabel : undefined}>
      {model ? (
        <ModelAvatar model={model} size={avatarSize} className="shrink-0" />
      ) : (
        <Sparkles size={avatarSize} aria-hidden className="text-muted-foreground" />
      )}
      <span
        title={compact ? undefined : modelLabel}
        className={cn(
          'text-xs',
          !compact && (canChangeModel ? (model ? 'text-foreground' : 'text-muted-foreground') : undefined),
          labelClassName
        )}>
        {modelDisplayLabel}
      </span>
      {!compact && !(iconOnly && model) && <ChevronDown size={14} aria-hidden className="text-muted-foreground" />}
    </Button>
  )

  return (
    <div className="inline-flex min-w-0 shrink-0 items-center gap-0.5">
      <ModelSelector
        allowPresentationSwitch
        multiple={false}
        includeAgentOnlyModels
        value={model}
        onSelect={onModelSelect}
        filter={modelFilter}
        shortcut={canChangeModel ? 'chat.model.select' : undefined}
        side={side}
        align={align}
        mountStrategy="lazy-keep"
        trigger={trigger}
      />
      {speedControl && !iconOnly ? (
        <ModelSpeedControl {...speedControl} side={side} align={align} compact={compact} />
      ) : null}
    </div>
  )
}

export interface AgentModelControlProps extends Pick<
  AgentConversationControlsProps,
  | 'agent'
  | 'model'
  | 'localView'
  | 'localSessionId'
  | 'selectModelLabel'
  | 'canChangeModel'
  | 'side'
  | 'iconOnly'
  | 'onModelSelect'
  | 'modelFilter'
> {
  align?: ModelSelectorAlign
  compact?: boolean
  speedControl?: Omit<ModelSpeedControlProps, 'side'>
  thoughtControl?: LocalAgentThoughtControlConfig
}

export function AgentModelControl({
  agent,
  model,
  localView,
  localSessionId,
  selectModelLabel,
  canChangeModel,
  side,
  align = 'start',
  compact = false,
  iconOnly = false,
  onModelSelect,
  modelFilter,
  speedControl,
  thoughtControl
}: AgentModelControlProps) {
  if (agent?.type === 'local') {
    return (
      <LocalAgentModelControl
        key={agent.id}
        agent={agent}
        info={localView?.info}
        cachedInfo={localView?.info === null ? localView.cachedInfo : undefined}
        connecting={localView?.connecting}
        providerId={localView?.providerId}
        presetId={localView?.presetId}
        sessionId={localSessionId}
        disabled={!canChangeModel}
        side={side}
        align={align}
        compact={compact}
        iconOnly={iconOnly}
        thoughtControl={thoughtControl}
      />
    )
  }

  return (
    <ModelControl
      model={model}
      selectModelLabel={selectModelLabel}
      canChangeModel={canChangeModel}
      side={side}
      align={align}
      compact={compact}
      iconOnly={iconOnly}
      onModelSelect={onModelSelect}
      modelFilter={modelFilter}
      speedControl={speedControl}
    />
  )
}

export function WorkspaceControl({
  workspace,
  workspaceId,
  workspaceChanging,
  workspaceWarning,
  selectWorkspaceLabel,
  side,
  iconOnly = false,
  compact = false,
  onWorkspaceChange
}: Pick<
  AgentConversationControlsProps,
  | 'workspace'
  | 'workspaceId'
  | 'workspaceChanging'
  | 'workspaceWarning'
  | 'selectWorkspaceLabel'
  | 'side'
  | 'iconOnly'
  | 'onWorkspaceChange'
> & { compact?: boolean }) {
  const { t } = useTranslation()
  const [menuOpen, setMenuOpen] = useState(false)
  const hasWarning = Boolean(workspaceWarning)
  const isSystemWorkspace = workspace?.type === 'system'
  const hasActiveUserWorkspace = Boolean(workspace && !isSystemWorkspace)
  const baseTriggerClassName = compact
    ? cn(
        'h-6.5 shrink-0 gap-1.5 rounded-md px-1.5 text-xs font-normal shadow-none hover:bg-background/70 active:bg-background/80',
        hasActiveUserWorkspace
          ? 'text-foreground [&_.lucide:not(.lucide-custom)]:text-muted-foreground hover:[&_.lucide:not(.lucide-custom)]:text-foreground focus-visible:[&_.lucide:not(.lucide-custom)]:text-foreground'
          : 'text-muted-foreground hover:text-foreground focus-visible:text-foreground'
      )
    : side === 'bottom'
      ? COMPOSER_BELOW_SELECTOR_BUTTON_CLASS
      : COMPOSER_SELECTOR_BUTTON_CLASS
  const iconSize = compact ? 14 : 16
  const chevronSize = compact ? 12 : 14
  const iconWrapClass = 'size-4'
  const labelMaxWidthClass = compact ? 'max-w-48' : 'max-w-40'
  const selectorValue = isSystemWorkspace ? null : workspaceId
  const workspaceLabel = isSystemWorkspace
    ? t('agent.session.workspace_selector.no_project')
    : (workspace?.name ?? selectWorkspaceLabel)
  const canQuickClearWorkspace = Boolean(onWorkspaceChange && workspace && !iconOnly)
  if (!onWorkspaceChange && workspace?.type === 'user' && workspace.path) {
    const openButtonContent = (
      <>
        {hasWarning ? (
          <TriangleAlert size={iconSize} style={{ width: iconSize, height: iconSize }} aria-hidden />
        ) : (
          <span className={cn('relative flex shrink-0 items-center justify-center', iconWrapClass)}>
            <WorkspaceIcon icon={workspace.icon} size={iconSize} className="text-muted-foreground" />
          </span>
        )}
        <span className={cn('truncate', labelMaxWidthClass, iconOnly && COMPOSER_ICON_ONLY_LABEL_CLASS)}>
          {workspaceLabel}
        </span>
      </>
    )
    return (
      <OpenTargetButton
        targetPath={workspace.path}
        pathKind="directory"
        primaryContent={openButtonContent}
        primaryClassName={cn(
          baseTriggerClassName,
          'relative',
          iconOnly && COMPOSER_ICON_ONLY_SELECTOR_BUTTON_CLASS,
          hasWarning &&
            'text-warning hover:text-warning [&_.lucide:not(.lucide-custom)]:text-warning hover:[&_.lucide:not(.lucide-custom)]:text-warning'
        )}
        menuClassName={cn(
          baseTriggerClassName,
          'px-0 text-muted-foreground',
          hasWarning &&
            'text-warning hover:text-warning [&_.lucide:not(.lucide-custom)]:text-warning hover:[&_.lucide:not(.lucide-custom)]:text-warning'
        )}
        tooltip={workspaceWarning}
      />
    )
  }

  const trigger = (
    <Button
      variant="ghost"
      size="sm"
      type="button"
      className={cn(
        baseTriggerClassName,
        !menuOpen && 'group',
        'relative',
        iconOnly ? COMPOSER_ICON_ONLY_SELECTOR_BUTTON_CLASS : side === 'bottom' && COMPOSER_TOP_BAR_SHRINK_CLASS,
        hasWarning &&
          'text-warning hover:text-warning [&_.lucide:not(.lucide-custom)]:text-warning hover:[&_.lucide:not(.lucide-custom)]:text-warning'
      )}
      disabled={!onWorkspaceChange || workspaceChanging}
      aria-label={workspaceWarning}
      onClick={(event) => {
        const target = event.target as Element | null
        if (!canQuickClearWorkspace || !target?.closest('[data-clear-workspace-button]')) {
          return
        }

        event.preventDefault()
        event.stopPropagation()
        if (!workspaceChanging) void onWorkspaceChange?.(null)
      }}>
      {hasWarning ? (
        <TriangleAlert size={iconSize} style={{ width: iconSize, height: iconSize }} aria-hidden />
      ) : isSystemWorkspace ? (
        <CircleSlash
          size={iconSize}
          style={{ width: iconSize, height: iconSize }}
          aria-hidden
          className="text-muted-foreground"
        />
      ) : (
        <span className={cn('relative flex shrink-0 items-center justify-center', iconWrapClass)}>
          <WorkspaceIcon
            icon={workspace?.icon}
            size={iconSize}
            className={cn(
              'text-muted-foreground transition-[transform,opacity] duration-200',
              canQuickClearWorkspace && !menuOpen && 'group-hover:scale-75 group-hover:opacity-0'
            )}
          />
          {canQuickClearWorkspace && (
            <NormalTooltip content={t('agent.session.workspace_selector.no_project')} side="top">
              <span
                data-clear-workspace-button
                data-testid="clear-workspace-button"
                aria-hidden
                className={cn(
                  'pointer-events-none absolute inset-0 z-10 flex scale-75 items-center justify-center rounded-full bg-transparent text-muted-foreground opacity-0 transition-[transform,opacity,color,background-color] duration-200 hover:bg-muted-foreground/25 hover:text-foreground active:scale-95',
                  !menuOpen && 'group-hover:pointer-events-auto group-hover:scale-100 group-hover:opacity-100',
                  workspaceChanging && 'cursor-not-allowed opacity-50'
                )}
                onMouseDown={(event) => event.preventDefault()}
                onPointerDown={(event) => event.preventDefault()}>
                <X size={10} className="stroke-[2.5]" />
              </span>
            </NormalTooltip>
          )}
        </span>
      )}
      <span className={cn('truncate', labelMaxWidthClass, iconOnly && COMPOSER_ICON_ONLY_LABEL_CLASS)}>
        {workspaceLabel}
      </span>
      {onWorkspaceChange ? (
        <ChevronDown size={chevronSize} aria-hidden className={cn('text-muted-foreground', iconOnly && 'hidden')} />
      ) : null}
    </Button>
  )

  const selector = onWorkspaceChange ? (
    <WorkspaceSelector
      value={selectorValue}
      onChange={onWorkspaceChange}
      shouldClearSelectionOnDelete={false}
      side={side}
      align="start"
      mountStrategy="lazy-keep"
      disabled={workspaceChanging}
      trigger={trigger}
      open={menuOpen}
      onOpenChange={setMenuOpen}
    />
  ) : (
    trigger
  )

  if (!hasWarning) return selector
  return <Tooltip content={workspaceWarning}>{selector}</Tooltip>
}

export interface AgentHandoffControlProps {
  currentAgentId?: string | null
  pendingAgent?: AgentEntity | null
  disabled?: boolean
  side?: 'top' | 'bottom'
  onSelectAgent: (agentId: string | null) => void
  onDialogCloseAutoFocus?: () => void
}

export function AgentHandoffControl({
  currentAgentId,
  pendingAgent,
  disabled = false,
  side = 'top',
  onSelectAgent,
  onDialogCloseAutoFocus
}: AgentHandoffControlProps) {
  const { t } = useTranslation()
  const [menuOpen, setMenuOpen] = useState(false)
  const hasPendingTarget = Boolean(pendingAgent && pendingAgent.id !== currentAgentId)

  const handleChange = (nextAgentId: string | null) => {
    if (!nextAgentId || nextAgentId === currentAgentId) {
      onSelectAgent(null)
      return
    }
    onSelectAgent(nextAgentId)
  }

  const trigger = (
    <Button
      variant="ghost"
      size="sm"
      type="button"
      data-testid="agent-handoff-trigger"
      data-handoff-pending={hasPendingTarget ? 'true' : undefined}
      disabled={disabled}
      className={cn(
        'h-6.5 shrink-0 gap-1.5 rounded-md px-1.5 text-xs font-normal shadow-none hover:bg-background/70 active:bg-background/80',
        hasPendingTarget
          ? 'bg-background/75 text-foreground'
          : 'text-muted-foreground hover:text-foreground focus-visible:text-foreground'
      )}>
      <ArrowLeftRight
        size={14}
        className={cn('size-3.5 shrink-0', hasPendingTarget && 'text-muted-foreground')}
        aria-hidden
      />
      {hasPendingTarget && pendingAgent ? (
        <>
          <AgentLabel
            agent={pendingAgent}
            avatarSize={14}
            classNames={{
              container: 'w-auto gap-1',
              name: 'max-w-40 text-xs'
            }}
          />
          <ChevronDown size={12} aria-hidden className="shrink-0 text-muted-foreground" />
        </>
      ) : (
        <span>{t('agent.session.handoff.trigger')}</span>
      )}
    </Button>
  )

  const selector = (
    <AgentSelector
      value={hasPendingTarget && pendingAgent ? pendingAgent.id : (currentAgentId ?? null)}
      onChange={handleChange}
      autoSelectOnCreate={false}
      side={side}
      align="start"
      mountStrategy="lazy-keep"
      open={menuOpen}
      onOpenChange={setMenuOpen}
      onDialogCloseAutoFocus={onDialogCloseAutoFocus}
      trigger={trigger}
    />
  )

  return (
    <Tooltip content={t('agent.session.handoff.trigger_tooltip')} isOpen={menuOpen || disabled ? false : undefined}>
      {selector}
    </Tooltip>
  )
}

export function AgentConversationControls({
  showModelControl = true,
  hideWorkspace = false,
  ...props
}: AgentConversationControlsProps) {
  return (
    <>
      <AgentControl {...props} />
      {showModelControl ? <AgentModelControl {...props} /> : null}
      {!hideWorkspace && <WorkspaceControl {...props} />}
    </>
  )
}
