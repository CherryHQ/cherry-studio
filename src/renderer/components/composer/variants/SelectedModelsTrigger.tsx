import { ChevronDown, Cpu, RotateCcw, X } from 'lucide-react'
import {
  type ComponentPropsWithoutRef,
  type Dispatch,
  type FocusEvent,
  type MouseEvent,
  type PointerEvent,
  type SetStateAction,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState
} from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Popover, PopoverAnchor, PopoverContent, ScrollArea } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import ModelAvatar from '@renderer/components/Avatar/ModelAvatar'
import { getModelDisplayTags, type ModelDisplayTag, ModelTag } from '@renderer/components/tags/Model'
import { getProviderDisplayName } from '@renderer/hooks/useProvider'
import { getProviderDisplayNameById } from '@renderer/utils/naming'
import type { Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

const MAX_VISIBLE_MULTI_MODEL_AVATARS = 3

interface SelectedModelsTriggerProps extends Omit<ComponentPropsWithoutRef<typeof Button>, 'children'> {
  models: Model[]
  assistantModel?: Model
  providers: Provider[]
  fallbackLabel: string
  iconOnly?: boolean
  compactLabel?: boolean
  popoverSide?: 'top' | 'bottom'
  popoverAlign?: 'start' | 'center' | 'end'
  suppressSelectionPopover?: boolean
  onModelsChange: (models: Model[]) => void
  onRestore: () => void
}

const MODEL_TAG_SIZE = 8

function getProviderName(model: Model, providers: Provider[]) {
  const provider = providers.find((currentProvider) => currentProvider.id === model.providerId)
  return getProviderDisplayName(provider) || getProviderDisplayNameById(model.providerId)
}

function SelectedModelTags({ tags }: { tags: ModelDisplayTag[] }) {
  if (tags.length === 0) return null

  return (
    <span className="flex shrink-0 items-center gap-0.5">
      {tags.map((tag) => (
        <ModelTag
          key={tag}
          tag={tag}
          size={MODEL_TAG_SIZE}
          showTooltip={false}
          showLabel={false}
          className="h-3.5 min-w-3.5 justify-center px-1 py-px"
        />
      ))}
    </span>
  )
}

interface SelectedModelsTriggerDeps {
  canShowSelectionPopover: boolean
  models: Model[]
  onClick?: SelectedModelsTriggerProps['onClick']
  onFocus?: SelectedModelsTriggerProps['onFocus']
  onModelsChange: (models: Model[]) => void
  onPointerEnter?: SelectedModelsTriggerProps['onPointerEnter']
  onPointerLeave?: SelectedModelsTriggerProps['onPointerLeave']
  onRestore: () => void
  setPopoverOpen: Dispatch<SetStateAction<boolean>>
}

function createSelectedModelsTriggerActions(depsRef: { current: SelectedModelsTriggerDeps }) {
  let closeTimer: number | null = null

  const clearCloseTimer = () => {
    if (closeTimer) {
      window.clearTimeout(closeTimer)
      closeTimer = null
    }
  }

  const closeSelectionPopover = () => {
    clearCloseTimer()
    depsRef.current.setPopoverOpen(false)
  }

  const openSelectionPopover = () => {
    clearCloseTimer()
    if (depsRef.current.canShowSelectionPopover) depsRef.current.setPopoverOpen(true)
  }

  const scheduleSelectionPopoverClose = () => {
    clearCloseTimer()
    if (!depsRef.current.canShowSelectionPopover) return

    closeTimer = window.setTimeout(() => {
      closeTimer = null
      depsRef.current.setPopoverOpen(false)
    }, 100)
  }

  const handlePopoverOpenChange = (nextOpen: boolean) => {
    if (nextOpen) {
      openSelectionPopover()
    } else {
      closeSelectionPopover()
    }
  }

  const handleRemove = (model: Model, event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault()
    event.stopPropagation()
    const { models, onModelsChange } = depsRef.current
    onModelsChange(models.filter((currentModel) => currentModel.id !== model.id))
  }

  const handleRestore = (event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault()
    event.stopPropagation()
    depsRef.current.onRestore()
  }

  const handleTriggerClick = (event: MouseEvent<HTMLButtonElement>) => {
    closeSelectionPopover()
    depsRef.current.onClick?.(event)
  }

  const handleTriggerFocus = (event: FocusEvent<HTMLButtonElement>) => {
    depsRef.current.onFocus?.(event)
    openSelectionPopover()
  }

  const handleTriggerPointerEnter = (event: PointerEvent<HTMLButtonElement>) => {
    depsRef.current.onPointerEnter?.(event)
    openSelectionPopover()
  }

  const handleTriggerPointerLeave = (event: PointerEvent<HTMLButtonElement>) => {
    depsRef.current.onPointerLeave?.(event)
    scheduleSelectionPopoverClose()
  }

  return {
    clearCloseTimer,
    closeSelectionPopover,
    openSelectionPopover,
    scheduleSelectionPopoverClose,
    handlePopoverOpenChange,
    handleRemove,
    handleRestore,
    handleTriggerClick,
    handleTriggerFocus,
    handleTriggerPointerEnter,
    handleTriggerPointerLeave
  }
}

export const SelectedModelsTrigger = ({
  ref,
  models,
  assistantModel,
  providers,
  fallbackLabel,
  iconOnly = false,
  compactLabel = false,
  popoverSide = 'bottom',
  popoverAlign = 'start',
  suppressSelectionPopover = false,
  onModelsChange,
  onRestore,
  className,
  'aria-label': ariaLabel,
  onClick,
  onFocus,
  onPointerEnter,
  onPointerLeave,
  ...buttonProps
}: SelectedModelsTriggerProps & { ref?: React.RefObject<HTMLButtonElement | null> }) => {
  const { t } = useTranslation()
  const [popoverOpen, setPopoverOpen] = useState(false)
  const singleModel = models.length === 1 ? models[0] : undefined
  const singleModelLabel = singleModel
    ? `${singleModel.name} | ${getProviderName(singleModel, providers)}`
    : fallbackLabel
  const singleModelDisplayLabel = singleModel ? (compactLabel ? singleModel.name : singleModelLabel) : fallbackLabel
  const avatarSize = 20
  const selectedModelsLabel = t('models.selection.selected_models')
  const hasSelectionPopover = models.length > 1
  const canShowSelectionPopover = hasSelectionPopover && !suppressSelectionPopover
  const hasVisibleTriggerIcon = models.length > 0

  const providerById = useMemo(() => new Map(providers.map((provider) => [provider.id, provider])), [providers])
  const modelProviderNames = useMemo(
    () => new Map(models.map((model) => [model.id, getProviderName(model, providers)])),
    [models, providers]
  )

  const [depsRef] = useState<{ current: SelectedModelsTriggerDeps }>(() => ({
    current: {
      canShowSelectionPopover,
      models,
      onClick,
      onFocus,
      onModelsChange,
      onPointerEnter,
      onPointerLeave,
      onRestore,
      setPopoverOpen
    }
  }))
  useLayoutEffect(() => {
    depsRef.current = {
      canShowSelectionPopover,
      models,
      onClick,
      onFocus,
      onModelsChange,
      onPointerEnter,
      onPointerLeave,
      onRestore,
      setPopoverOpen
    }
  }, [
    canShowSelectionPopover,
    depsRef,
    models,
    onClick,
    onFocus,
    onModelsChange,
    onPointerEnter,
    onPointerLeave,
    onRestore
  ])
  const [actions] = useState(() => createSelectedModelsTriggerActions(depsRef))

  useEffect(() => {
    if (!canShowSelectionPopover) actions.closeSelectionPopover()
  }, [actions, canShowSelectionPopover])

  useEffect(() => actions.clearCloseTimer, [actions])

  const content = (
    <div className="w-82 max-w-[calc(100vw-2rem)] text-popover-foreground" data-testid="selected-models-popover">
      <div className="px-3 pt-2 pb-1 text-[11px] font-medium text-muted-foreground">{selectedModelsLabel}</div>
      {models.length > 0 ? (
        <ScrollArea
          viewportProps={{ className: 'overflow-x-hidden', 'data-testid': 'selected-models-list' }}
          className="max-h-64">
          {models.map((model) => {
            const providerName = modelProviderNames.get(model.id) ?? model.providerId
            const tags = getModelDisplayTags(model, undefined, providerById.get(model.providerId))
            const hasTags = tags.length > 0
            const hasRightMeta = model.contextWindow != null

            return (
              <div
                key={model.id}
                className="group mx-1.5 grid h-10.5 grid-cols-[18px_minmax(0,1fr)_auto_auto] items-start gap-x-2 rounded-md px-2 py-[5px] transition-[color] hover:bg-accent/45"
                data-testid={`selected-model-row-${model.id}`}>
                <div className="flex h-8 w-4.5 shrink-0 items-center justify-center">
                  <ModelAvatar model={model} size={16} />
                </div>
                <div className="min-w-0">
                  <div className="flex h-4 min-w-0 items-center">
                    <span className="truncate text-[12px] leading-4 font-medium">{model.name}</span>
                  </div>
                  <div
                    className={cn(
                      'mt-0.5 flex h-3.5 min-w-0 items-center gap-1.5 text-[11px] leading-3.5 text-foreground-tertiary',
                      !hasTags && 'invisible'
                    )}>
                    {hasTags ? <SelectedModelTags tags={tags} /> : null}
                  </div>
                </div>
                <div className="grid max-w-24 shrink-0 justify-items-end">
                  <span className="h-4 max-w-24 truncate text-[11px] leading-4 text-foreground-tertiary">
                    {providerName}
                  </span>
                  <span
                    className={cn(
                      'mt-0.5 h-3.5 max-w-24 truncate text-[11px] leading-3.5 text-foreground-tertiary',
                      !hasRightMeta && 'invisible'
                    )}>
                    {hasRightMeta ? t('models.selection.context_window', { count: model.contextWindow }) : null}
                  </span>
                </div>
                <div className="flex h-8 w-0 items-center justify-center overflow-hidden opacity-0 transition-[width,opacity] group-hover:w-4 group-hover:opacity-100 focus-within:w-4 focus-within:opacity-100">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t('models.selection.remove_model', { name: model.name })}
                    className="size-4 min-h-4 shrink-0 rounded p-0 text-muted-foreground shadow-none transition-colors hover:bg-accent hover:text-foreground focus-visible:opacity-100 [&_svg]:size-3"
                    onClick={(event) => actions.handleRemove(model, event)}>
                    <X />
                  </Button>
                </div>
              </div>
            )
          })}
        </ScrollArea>
      ) : null}
      <div className="mt-1 border-t border-border px-1.5 pt-1 pb-1">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 w-full justify-start gap-2 px-2 text-xs shadow-none"
          onClick={actions.handleRestore}>
          <RotateCcw className="size-3.5" />
          <span>{t('models.selection.restore_default')}</span>
          {assistantModel ? (
            <span className="ml-auto truncate text-muted-foreground">{assistantModel.name}</span>
          ) : null}
        </Button>
      </div>
    </div>
  )

  return (
    <Popover open={canShowSelectionPopover ? popoverOpen : false} onOpenChange={actions.handlePopoverOpenChange}>
      <PopoverAnchor asChild>
        <Button
          ref={ref}
          variant="ghost"
          size="sm"
          className={cn('min-w-0', className, iconOnly && hasVisibleTriggerIcon && 'w-8 justify-center px-0')}
          data-composer-model-picker={compactLabel || undefined}
          aria-label={ariaLabel ?? selectedModelsLabel}
          title={compactLabel && models.length <= 1 ? singleModelLabel : undefined}
          {...buttonProps}
          onClick={actions.handleTriggerClick}
          onFocus={actions.handleTriggerFocus}
          onPointerEnter={actions.handleTriggerPointerEnter}
          onPointerLeave={actions.handleTriggerPointerLeave}>
          {models.length > 1 ? (
            <span className="flex shrink-0 items-center gap-1" data-testid="selected-models-trigger-icons">
              {models.slice(0, MAX_VISIBLE_MULTI_MODEL_AVATARS).map((model) => (
                <span key={model.id} className="shrink-0">
                  <ModelAvatar model={model} size={avatarSize} />
                </span>
              ))}
              {models.length > MAX_VISIBLE_MULTI_MODEL_AVATARS ? (
                <span
                  data-testid="selected-models-trigger-overflow"
                  className="shrink-0 rounded-full bg-muted px-1 text-[10px] leading-4 font-medium text-muted-foreground tabular-nums">
                  +{models.length - MAX_VISIBLE_MULTI_MODEL_AVATARS}
                </span>
              ) : null}
            </span>
          ) : (
            <>
              {singleModel ? <ModelAvatar model={singleModel} size={avatarSize} /> : null}
              {!singleModel && compactLabel && (
                <Cpu
                  size={20}
                  aria-hidden
                  className="hidden shrink-0 group-data-[composer-model-icon-only]/composer:block"
                />
              )}
              <span
                className={cn(
                  compactLabel
                    ? 'max-w-40 truncate group-data-[composer-model-icon-only]/composer:sr-only'
                    : 'max-w-52 truncate',
                  iconOnly && singleModel && 'sr-only'
                )}
                title={compactLabel ? undefined : singleModelLabel}>
                {singleModelDisplayLabel}
              </span>
            </>
          )}
          {!compactLabel && !(iconOnly && hasVisibleTriggerIcon) && (
            <ChevronDown size={14} aria-hidden className="text-muted-foreground" />
          )}
        </Button>
      </PopoverAnchor>
      {canShowSelectionPopover ? (
        <PopoverContent
          align={popoverAlign}
          side={popoverSide}
          sideOffset={6}
          className="w-auto max-w-none overflow-hidden p-0"
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
          onPointerEnter={actions.clearCloseTimer}
          onPointerLeave={actions.closeSelectionPopover}>
          {content}
        </PopoverContent>
      ) : null}
    </Popover>
  )
}

SelectedModelsTrigger.displayName = 'SelectedModelsTrigger'
