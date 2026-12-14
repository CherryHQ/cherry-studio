import { Bot, ChevronDown, CircleSlash, Folder, Sparkles, TriangleAlert, X } from 'lucide-react'
import React, { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, EmojiIcon, NormalTooltip, Tooltip } from '@cherrystudio/ui'
import { AssistantAvatarImage } from '@renderer/components/Avatar/AssistantAvatarImage'
import ModelAvatar from '@renderer/components/Avatar/ModelAvatar'
import { CherryCloudModelSelector as ModelSelector } from '@renderer/components/cherryCloud/CherryCloudModelSelector'
import { LocalAgentIcon } from '@renderer/components/icons/LocalAgentIcon'
import {
  type ModelSelectorAlign,
  type ModelSelectorFilter,
  type ModelSelectorReasoningConfig
} from '@renderer/components/ModelSelector'
import { ModelSpeedControl, type ModelSpeedControlProps } from '@renderer/components/ModelSpeedControl'
import { OpenTargetButton } from '@renderer/components/OpenTarget'
import { type ResourceEditDialogTarget } from '@renderer/components/resourceCatalog/dialogs/edit'
import { AgentSelector } from '@renderer/components/resourceCatalog/selectors'
import { WorkspaceSelector } from '@renderer/components/resourceCatalog/WorkspaceSelector'
import { useProviderDisplayName } from '@renderer/hooks/useProvider'
import { getAgentAvatarFromConfiguration } from '@renderer/utils/agent'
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
  COMPOSER_PROFILE_AVATAR_BUTTON_CLASS,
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
  Partial<Pick<AgentWorkspaceEntity, 'id' | 'name' | 'path'>>

const COMPOSER_COMPACT_MODEL_BUTTON_CLASS =
  'h-7 shrink-0 gap-1.5 rounded-md px-1.5 text-xs text-muted-foreground hover:text-foreground focus-visible:text-foreground dark:text-foreground dark:hover:text-foreground dark:focus-visible:text-foreground'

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
  shouldAutoSelectCreatedAgent: boolean
  side: 'top' | 'bottom'
  iconOnly?: boolean
  showModelControl?: boolean
  agentTriggerMode: 'selector' | 'edit'
  canChangeModel: boolean
  onAgentChange: (agentId: string | null) => void | Promise<void>
  onModelSelect: (model: Model | undefined) => void
  onWorkspaceChange?: (workspaceId: string | null) => void | Promise<void>
  modelFilter?: ModelSelectorFilter
  onAgentDialogCloseAutoFocus?: () => void
  /** When given, the avatar becomes its own button (the profile pane toggle); the name keeps its action. */
  onAvatarClick?: () => void
  avatarActive?: boolean
  /** Omit the agent avatar/name edit trigger (e.g. in the top bar). */
  hideAgentControl?: boolean
  hideWorkspace?: boolean
}

function AgentControl({
  agent,
  selectAgentLabel,
  agentChanging,
  shouldAutoSelectCreatedAgent,
  side,
  iconOnly = false,
  agentTriggerMode,
  onAgentDialogCloseAutoFocus,
  onAgentChange,
  onAvatarClick,
  avatarActive = false
}: Pick<
  AgentConversationControlsProps,
  | 'agent'
  | 'selectAgentLabel'
  | 'agentChanging'
  | 'shouldAutoSelectCreatedAgent'
  | 'side'
  | 'iconOnly'
  | 'agentTriggerMode'
  | 'onAgentDialogCloseAutoFocus'
  | 'onAgentChange'
  | 'onAvatarClick'
  | 'avatarActive'
>) {
  const { t } = useTranslation()
  const baseTriggerClassName = side === 'bottom' ? COMPOSER_BELOW_SELECTOR_BUTTON_CLASS : COMPOSER_SELECTOR_BUTTON_CLASS
  // `side` is where menus open: the top bar's open downward.
  const triggerClassName = cn(
    baseTriggerClassName,
    iconOnly ? COMPOSER_ICON_ONLY_SELECTOR_BUTTON_CLASS : side === 'bottom' && COMPOSER_TOP_BAR_SHRINK_CLASS
  )
  const labelClassName = cn('truncate', iconOnly && COMPOSER_ICON_ONLY_LABEL_CLASS)
  const [agentEditDialogTarget, setAgentEditDialogTarget] = useState<ResourceEditDialogTarget | null>(null)

  const avatarButton =
    onAvatarClick && agent ? (
      <button
        type="button"
        aria-label={t('chat.profile_pane.open', { name: agent.name })}
        aria-pressed={avatarActive}
        onClick={onAvatarClick}
        className={COMPOSER_PROFILE_AVATAR_BUTTON_CLASS}>
        {agent.localRuntime ? (
          <LocalAgentIcon presetId={agent.localRuntime.presetId} size={20} />
        ) : (
          <AssistantAvatarImage
            src={agent.avatarSrc}
            alt=""
            size={20}
            className="max-w-none rounded-full object-cover"
            fallback={<EmojiIcon emoji={getAgentAvatarFromConfiguration(agent.configuration)} size={20} />}
          />
        )}
      </button>
    ) : null

  const agentTrigger = (
    <Button
      variant="ghost"
      size="sm"
      className={triggerClassName}
      disabled={agentChanging || (agentTriggerMode === 'edit' && !agent)}
      onClick={
        agentTriggerMode === 'edit' && agent
          ? () => setAgentEditDialogTarget({ kind: 'agent', id: agent.id })
          : undefined
      }>
      {agent ? (
        <AgentLabel
          agent={agent}
          avatarSize={20}
          hideIcon={!!avatarButton}
          classNames={{
            name: cn('max-w-40 text-xs', iconOnly && COMPOSER_ICON_ONLY_LABEL_CLASS),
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
        // Beside the avatar, the chevron alone is the icon-only switch control.
        <ChevronDown size={14} className={cn('text-muted-foreground', iconOnly && !avatarButton && 'hidden')} />
      ) : null}
    </Button>
  )

  if (agentTriggerMode === 'edit') {
    return (
      <>
        {avatarButton}
        {/* Icon-only, the avatar already stands for the Agent and its pane opens the editor. */}
        {iconOnly && avatarButton ? null : agentTrigger}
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
    <>
      {avatarButton}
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
    </>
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
  reasoning,
  speedControl
}: Pick<
  AgentConversationControlsProps,
  'model' | 'selectModelLabel' | 'canChangeModel' | 'side' | 'iconOnly' | 'onModelSelect' | 'modelFilter'
> & {
  align?: ModelSelectorAlign
  compact?: boolean
  reasoning?: ModelSelectorReasoningConfig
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
    compact ? 'max-w-40 truncate' : 'max-w-52 truncate',
    iconOnly && model && COMPOSER_ICON_ONLY_LABEL_CLASS
  )
  const loadedProviderName = useProviderDisplayName(model?.providerId)
  const providerName = model ? loadedProviderName || getProviderDisplayNameById(model.providerId) : undefined
  const modelLabel = model ? `${model.name} | ${providerName}` : selectModelLabel
  const modelDisplayLabel = model ? (compact ? model.name : modelLabel) : selectModelLabel
  const avatarSize = compact ? 16 : 20
  const trigger = (
    <Button variant="ghost" size="sm" className={triggerClassName} disabled={!canChangeModel}>
      {model ? (
        <ModelAvatar model={model} size={avatarSize} className="shrink-0" />
      ) : (
        <Sparkles size={avatarSize} aria-hidden className="text-muted-foreground" />
      )}
      <span
        title={modelLabel}
        className={cn(
          'text-xs',
          !compact && (canChangeModel ? (model ? 'text-foreground' : 'text-muted-foreground') : undefined),
          labelClassName
        )}>
        {modelDisplayLabel}
      </span>
      <ChevronDown
        size={compact ? 13 : 14}
        aria-hidden
        className={cn('text-muted-foreground', iconOnly && model && 'hidden')}
      />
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
        reasoning={reasoning}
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
  reasoning?: ModelSelectorReasoningConfig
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
  reasoning,
  speedControl,
  thoughtControl
}: AgentModelControlProps) {
  if (agent?.type === 'local') {
    return (
      <LocalAgentModelControl
        key={agent.id}
        agent={agent}
        info={localView?.info}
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
      reasoning={reasoning}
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
  const baseTriggerClassName = compact
    ? 'h-6.5 shrink-0 gap-1.5 rounded-md px-1.5 text-xs font-medium text-foreground shadow-none hover:bg-background/70 active:bg-background/80'
    : side === 'bottom'
      ? COMPOSER_BELOW_SELECTOR_BUTTON_CLASS
      : COMPOSER_SELECTOR_BUTTON_CLASS
  const iconSize = compact ? 14 : 20
  const chevronSize = compact ? 12 : 14
  const iconWrapClass = compact ? 'size-4' : 'size-5'
  const labelMaxWidthClass = compact ? 'max-w-48' : 'max-w-40'
  const hasWarning = Boolean(workspaceWarning)
  const isSystemWorkspace = workspace?.type === 'system'
  const selectorValue = isSystemWorkspace ? null : workspaceId
  const workspaceLabel = isSystemWorkspace
    ? t('agent.session.workspace_selector.no_project')
    : (workspace?.name ?? selectWorkspaceLabel)
  const canQuickClearWorkspace = Boolean(onWorkspaceChange && workspace && !iconOnly)
  if (!onWorkspaceChange && workspace?.type === 'user' && workspace.path) {
    const openButtonContent = (
      <>
        {hasWarning ? (
          <TriangleAlert size={iconSize} aria-hidden />
        ) : (
          <span className={cn('relative flex shrink-0 items-center justify-center', iconWrapClass)}>
            <Folder size={iconSize} aria-hidden className="shrink-0 text-muted-foreground" />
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
          hasWarning && 'text-warning hover:text-warning'
        )}
        menuClassName={cn(
          baseTriggerClassName,
          'px-0 text-muted-foreground',
          hasWarning && 'text-warning hover:text-warning'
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
        hasWarning && 'text-warning hover:text-warning'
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
        <TriangleAlert size={iconSize} aria-hidden />
      ) : isSystemWorkspace ? (
        <CircleSlash size={iconSize} aria-hidden className="text-muted-foreground" />
      ) : (
        <span className={cn('relative flex shrink-0 items-center justify-center', iconWrapClass)}>
          <Folder
            size={iconSize}
            aria-hidden
            className={cn(
              'shrink-0 text-muted-foreground transition-all duration-200',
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
                  'pointer-events-none absolute inset-0 z-10 flex scale-75 items-center justify-center rounded-full bg-transparent text-muted-foreground opacity-0 transition-all duration-200 hover:bg-muted-foreground/25 hover:text-foreground active:scale-95',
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

export function AgentConversationControls({
  showModelControl = true,
  hideWorkspace = false,
  ...props
}: AgentConversationControlsProps) {
  return (
    <>
      {!props.hideAgentControl && <AgentControl {...props} />}
      {showModelControl ? <AgentModelControl {...props} /> : null}
      {!hideWorkspace && <WorkspaceControl {...props} />}
    </>
  )
}
