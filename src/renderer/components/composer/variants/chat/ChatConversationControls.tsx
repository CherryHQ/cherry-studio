import { Bot, ChevronDown, Cpu } from 'lucide-react'
import { useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, EmojiIcon } from '@cherrystudio/ui'
import { AssistantAvatarImage } from '@renderer/components/Avatar/AssistantAvatarImage'
import ModelAvatar from '@renderer/components/Avatar/ModelAvatar'
import { CherryCloudModelSelector as ModelSelector } from '@renderer/components/cherryCloud/CherryCloudModelSelector'
import {
  getProviderDisplayName,
  type ModelSelectorAlign,
  type ModelSelectorFilter,
  type ModelSelectorReasoningConfig
} from '@renderer/components/ModelSelector'
import { ModelSpeedControl, type ModelSpeedControlProps } from '@renderer/components/ModelSpeedControl'
import { openResourceEditDialog } from '@renderer/components/resourceCatalog/dialogs/ResourceEditDialogEventHost'
import { AssistantSelector } from '@renderer/components/resourceCatalog/selectors'
import { getLeadingEmoji, getProviderDisplayNameById } from '@renderer/utils/naming'
import { cn } from '@renderer/utils/style'
import type { Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { isNonChatModel } from '@shared/utils/model'

import { SelectedModelsTrigger } from '../SelectedModelsTrigger'
import {
  COMPOSER_BELOW_SELECTOR_BUTTON_CLASS,
  COMPOSER_ICON_ONLY_LABEL_CLASS,
  COMPOSER_ICON_ONLY_SELECTOR_BUTTON_CLASS,
  COMPOSER_SELECTOR_BUTTON_CLASS,
  COMPOSER_TOP_BAR_SHRINK_CLASS
} from '../shared/ComposerControlScaffolding'

const COMPOSER_COMPACT_MODEL_BUTTON_CLASS =
  'h-7 shrink-0 gap-1.5 rounded-md px-1.5 text-xs text-muted-foreground hover:text-foreground focus-visible:text-foreground'

export interface ChatModelControlProps {
  model?: Model
  modelPending?: boolean
  providers: Provider[]
  mentionedModels: Model[]
  mentionedModelSelectorValue: Model[]
  lockedMentionedModels: Model[]
  mentionedModelMultiSelectMode: boolean
  selectModelLabel: string
  useMentionedModelSelector?: boolean
  side: 'top' | 'bottom'
  align?: ModelSelectorAlign
  compact?: boolean
  iconOnly?: boolean
  reasoning?: ModelSelectorReasoningConfig
  speedControl?: Omit<ModelSpeedControlProps, 'side'>
  onModelSelect: (model: Model | undefined) => void
  onMentionedModelsSelect: (models: Model[]) => void
  onMentionedModelMultiSelectModeChange: (enabled: boolean) => void
  onMentionedModelSelectorRestore: () => void
}

export function ChatModelControl({
  model,
  modelPending,
  providers,
  mentionedModels,
  mentionedModelSelectorValue,
  lockedMentionedModels,
  mentionedModelMultiSelectMode,
  selectModelLabel,
  useMentionedModelSelector,
  side,
  align = 'start',
  compact = false,
  iconOnly = false,
  reasoning,
  speedControl,
  onModelSelect,
  onMentionedModelsSelect,
  onMentionedModelMultiSelectModeChange,
  onMentionedModelSelectorRestore
}: ChatModelControlProps) {
  const chatModelFilter = useCallback<ModelSelectorFilter>((candidate) => !isNonChatModel(candidate), [])
  const triggerClassName = compact
    ? COMPOSER_COMPACT_MODEL_BUTTON_CLASS
    : side === 'bottom'
      ? COMPOSER_BELOW_SELECTOR_BUTTON_CLASS
      : COMPOSER_SELECTOR_BUTTON_CLASS
  const shrinkClassName = !compact && side === 'bottom' && COMPOSER_TOP_BAR_SHRINK_CLASS
  const modelTriggerClassName = cn(
    triggerClassName,
    iconOnly && model ? COMPOSER_ICON_ONLY_SELECTOR_BUTTON_CLASS : shrinkClassName
  )
  const modelLabelClassName = cn('truncate', iconOnly && model && COMPOSER_ICON_ONLY_LABEL_CLASS)
  const isMentionedModelSelectorLocked = lockedMentionedModels.length > 1
  const selectedMentionedModels = isMentionedModelSelectorLocked
    ? lockedMentionedModels
    : useMentionedModelSelector
      ? mentionedModelSelectorValue
      : mentionedModels
  const mentionedModelTriggerClassName = cn(
    triggerClassName,
    iconOnly && selectedMentionedModels.length > 0 ? COMPOSER_ICON_ONLY_SELECTOR_BUTTON_CLASS : shrinkClassName
  )
  const modelProvider = model ? providers.find((provider) => provider.id === model.providerId) : undefined
  const modelProviderName = model
    ? modelProvider
      ? getProviderDisplayName(modelProvider)
      : getProviderDisplayNameById(model.providerId)
    : undefined
  const modelLabel = model ? `${model.name} | ${modelProviderName}` : selectModelLabel
  const modelDisplayLabel = model ? (compact ? model.name : modelLabel) : selectModelLabel
  const speedControlNode =
    speedControl && !iconOnly ? (
      <ModelSpeedControl {...speedControl} side={side} align={align} compact={compact} />
    ) : null
  const [mentionedModelSelectorOpen, setMentionedModelSelectorOpen] = useState(false)
  const handleMentionedModelSelect = useCallback(
    (nextModels: Model[]) => {
      onMentionedModelsSelect(nextModels)
    },
    [onMentionedModelsSelect]
  )
  const handleMentionedModelMultiSelectModeChange = useCallback(
    (nextEnabled: boolean) => {
      onMentionedModelMultiSelectModeChange(nextEnabled)
    },
    [onMentionedModelMultiSelectModeChange]
  )

  if (useMentionedModelSelector && isMentionedModelSelectorLocked) {
    return (
      <SelectedModelsTrigger
        className={mentionedModelTriggerClassName}
        disabled
        iconOnly={iconOnly}
        compactLabel={compact}
        popoverSide={side}
        popoverAlign={align}
        models={selectedMentionedModels}
        assistantModel={model}
        providers={providers}
        fallbackLabel={selectModelLabel}
        suppressSelectionPopover
        onModelsChange={() => undefined}
        onRestore={() => undefined}
      />
    )
  }

  if (useMentionedModelSelector) {
    return (
      <div className="inline-flex min-w-0 shrink-0 items-center gap-0.5">
        <ModelSelector
          allowPresentationSwitch
          multiple
          value={mentionedModelSelectorValue}
          onSelect={handleMentionedModelSelect}
          open={mentionedModelSelectorOpen}
          onOpenChange={setMentionedModelSelectorOpen}
          multiSelectMode={mentionedModelMultiSelectMode}
          onMultiSelectModeChange={handleMentionedModelMultiSelectModeChange}
          filter={chatModelFilter}
          reasoning={reasoning}
          shortcut="chat.model.select"
          side={side}
          align={align}
          mountStrategy="lazy-keep"
          trigger={
            <SelectedModelsTrigger
              className={mentionedModelTriggerClassName}
              disabled={modelPending}
              iconOnly={iconOnly}
              compactLabel={compact}
              popoverSide={side}
              popoverAlign={align}
              models={selectedMentionedModels}
              assistantModel={model}
              providers={providers}
              fallbackLabel={selectModelLabel}
              suppressSelectionPopover={mentionedModelSelectorOpen}
              onModelsChange={handleMentionedModelSelect}
              onRestore={onMentionedModelSelectorRestore}
            />
          }
        />
        {speedControlNode}
      </div>
    )
  }

  return (
    <div className="inline-flex min-w-0 shrink-0 items-center gap-0.5">
      <ModelSelector
        allowPresentationSwitch
        multiple={false}
        value={model}
        onSelect={onModelSelect}
        filter={chatModelFilter}
        reasoning={reasoning}
        shortcut="chat.model.select"
        side={side}
        align={align}
        mountStrategy="lazy-keep"
        trigger={
          <Button
            variant="ghost"
            size="sm"
            className={modelTriggerClassName}
            disabled={modelPending}
            data-composer-model-picker={compact || undefined}
            title={compact ? modelLabel : undefined}>
            {model ? <ModelAvatar model={model} size={20} className="shrink-0" /> : null}
            {!model && compact && (
              <Cpu
                size={20}
                aria-hidden
                className="hidden shrink-0 group-data-[composer-model-icon-only]/composer:block"
              />
            )}
            <span
              className={cn(
                compact ? 'max-w-40 group-data-[composer-model-icon-only]/composer:sr-only' : 'max-w-52',
                modelLabelClassName
              )}
              title={compact ? undefined : modelLabel}>
              {modelDisplayLabel}
            </span>
            <ChevronDown
              size={compact ? 13 : 14}
              aria-hidden
              className={cn(
                'text-muted-foreground',
                compact && 'group-data-[composer-model-icon-only]/composer:hidden',
                iconOnly && model && 'hidden'
              )}
            />
          </Button>
        }
      />
      {speedControlNode}
    </div>
  )
}

export interface ChatConversationControlsProps {
  assistantId: string | null
  assistantName: string
  assistantEmoji?: string
  /** An uploaded avatar, shown instead of the emoji. */
  assistantAvatarSrc?: string
  model?: Model
  modelPending?: boolean
  providers: Provider[]
  mentionedModels: Model[]
  mentionedModelSelectorValue: Model[]
  lockedMentionedModels: Model[]
  mentionedModelMultiSelectMode: boolean
  selectModelLabel: string
  useMentionedModelSelector?: boolean
  showModelControl?: boolean
  shouldAutoSelectCreatedAssistant: boolean
  assistantTriggerAction?: 'select' | 'edit' | 'hidden'
  side: 'top' | 'bottom'
  iconOnly?: boolean
  onDialogCloseAutoFocus?: () => void
  onAssistantChange: (assistantId: string | null) => void | Promise<void>
  onModelSelect: (model: Model | undefined) => void
  onMentionedModelsSelect: (models: Model[]) => void
  onMentionedModelMultiSelectModeChange: (enabled: boolean) => void
  onMentionedModelSelectorRestore: () => void
}

export function ChatConversationControls({
  assistantId,
  assistantName,
  assistantEmoji,
  assistantAvatarSrc,
  model,
  modelPending,
  providers,
  mentionedModels,
  mentionedModelSelectorValue,
  lockedMentionedModels,
  mentionedModelMultiSelectMode,
  selectModelLabel,
  useMentionedModelSelector,
  showModelControl = true,
  shouldAutoSelectCreatedAssistant,
  assistantTriggerAction = 'select',
  side,
  iconOnly = false,
  onDialogCloseAutoFocus,
  onAssistantChange,
  onModelSelect,
  onMentionedModelsSelect,
  onMentionedModelMultiSelectModeChange,
  onMentionedModelSelectorRestore
}: ChatConversationControlsProps) {
  const { t } = useTranslation()
  const assistantIcon = assistantEmoji || getLeadingEmoji(assistantName)
  const triggerClassName = side === 'bottom' ? COMPOSER_BELOW_SELECTOR_BUTTON_CLASS : COMPOSER_SELECTOR_BUTTON_CLASS
  // `side` is where menus open: the top bar's open downward.
  const shrinkClassName = side === 'bottom' && COMPOSER_TOP_BAR_SHRINK_CLASS
  const compactTriggerClassName = cn(
    triggerClassName,
    iconOnly ? COMPOSER_ICON_ONLY_SELECTOR_BUTTON_CLASS : shrinkClassName
  )
  const labelClassName = cn('truncate', iconOnly && COMPOSER_ICON_ONLY_LABEL_CLASS)
  const handleAssistantEdit = useCallback(() => {
    if (!assistantId) return
    openResourceEditDialog({ kind: 'assistant', id: assistantId })
  }, [assistantId])

  const assistantAvatar = (
    <AssistantAvatarImage
      src={assistantAvatarSrc}
      alt=""
      size={20}
      className="max-w-none shrink-0 rounded-full object-cover"
      fallback={
        assistantIcon ? <EmojiIcon emoji={assistantIcon} size={20} /> : iconOnly ? <Bot size={16} aria-hidden /> : null
      }
    />
  )

  const assistantTrigger = (
    <Button
      variant="ghost"
      size="sm"
      className={compactTriggerClassName}
      disabled={assistantTriggerAction === 'edit' && !assistantId}
      aria-label={assistantTriggerAction === 'edit' ? `${t('assistants.edit.title')}: ${assistantName}` : undefined}
      onClick={assistantTriggerAction === 'edit' ? handleAssistantEdit : undefined}>
      {assistantAvatar}
      <span className={cn('max-w-40', labelClassName)}>{assistantName}</span>
      {assistantTriggerAction === 'select' && (
        <ChevronDown size={14} aria-hidden className={cn('text-muted-foreground', iconOnly && 'hidden')} />
      )}
    </Button>
  )

  return (
    <>
      {assistantTriggerAction === 'edit' && assistantTrigger}
      {assistantTriggerAction === 'select' && (
        <AssistantSelector
          multi={false}
          value={assistantId}
          onChange={onAssistantChange}
          autoSelectOnCreate={shouldAutoSelectCreatedAssistant}
          side={side}
          align="start"
          mountStrategy="lazy-keep"
          onDialogCloseAutoFocus={onDialogCloseAutoFocus}
          trigger={assistantTrigger}
        />
      )}
      {showModelControl ? (
        <ChatModelControl
          model={model}
          modelPending={modelPending}
          providers={providers}
          mentionedModels={mentionedModels}
          mentionedModelSelectorValue={mentionedModelSelectorValue}
          lockedMentionedModels={lockedMentionedModels}
          mentionedModelMultiSelectMode={mentionedModelMultiSelectMode}
          selectModelLabel={selectModelLabel}
          useMentionedModelSelector={useMentionedModelSelector}
          side={side}
          iconOnly={iconOnly}
          onModelSelect={onModelSelect}
          onMentionedModelsSelect={onMentionedModelsSelect}
          onMentionedModelMultiSelectModeChange={onMentionedModelMultiSelectModeChange}
          onMentionedModelSelectorRestore={onMentionedModelSelectorRestore}
        />
      ) : null}
    </>
  )
}
