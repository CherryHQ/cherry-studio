import { ChevronDown } from 'lucide-react'
import type { ComponentProps, FC } from 'react'
import { useId } from 'react'

import { Avatar, AvatarFallback, Button } from '@cherrystudio/ui'
import { useIcon } from '@cherrystudio/ui/icons'
import { CherryCloudModelSelector as ModelSelector } from '@renderer/components/cherryCloud/CherryCloudModelSelector'
import type { CherryCloudOfferFilter } from '@renderer/components/cherryCloud/useCherryCloudModelSelectorData'
import { getProviderDisplayName, type ModelSelectorFilter } from '@renderer/components/ModelSelector'
import { getModelLogoRef } from '@renderer/utils/model'
import { cn } from '@renderer/utils/style'
import { type Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

export interface ModelSelectorTriggerProps extends Omit<ComponentProps<typeof Button>, 'children' | 'onSelect'> {
  model?: Model
  providers: Provider[]
  placeholder: string
  compact?: boolean
}

export interface DefaultModelSelectorProps extends ModelSelectorTriggerProps {
  filter: ModelSelectorFilter
  isModelDisabled?: ModelSelectorFilter
  includeAgentOnlyModels?: boolean
  showSubscriptionOffers?: boolean
  forUtilityTask?: boolean
  offerFilter?: CherryCloudOfferFilter
  noneOptionLabel?: string
  onSelect: (model: Model | undefined) => void
}

const getModelInitial = (model: Model) => model.name.trim().charAt(0) || 'M'

export const ModelSelectorTriggerButton: FC<ModelSelectorTriggerProps> = ({
  model,
  providers,
  placeholder,
  compact,
  className,
  ...props
}) => {
  const provider = model ? providers.find((item) => item.id === model.providerId) : undefined
  const providerName = provider ? getProviderDisplayName(provider) : undefined
  const icon = useIcon(model ? getModelLogoRef(model) : undefined)
  const contentId = useId()

  return (
    <Button
      // A label replaces the button's content as its name, so the content still has to be announced.
      aria-describedby={props['aria-label'] ? `${contentId}-model ${contentId}-provider` : undefined}
      {...props}
      type="button"
      variant="outline"
      size={compact ? 'lg' : 'default'}
      className={cn(
        'min-w-0 flex-1 justify-between px-2.5 text-left font-normal',
        compact ? 'h-9' : 'h-7.5',
        className
      )}>
      <span className="flex min-w-0 flex-1 items-center gap-2">
        {model && icon ? (
          <icon.Avatar size={20} />
        ) : model ? (
          <Avatar size="sm">
            <AvatarFallback>{getModelInitial(model)}</AvatarFallback>
          </Avatar>
        ) : null}
        <span id={`${contentId}-model`} className="min-w-0 flex-1 truncate">
          {model?.name ?? placeholder}
        </span>
        {providerName && (
          <span id={`${contentId}-provider`} className="max-w-[32%] truncate text-xs text-muted-foreground">
            {providerName}
          </span>
        )}
      </span>
      <ChevronDown size={14} className="shrink-0 text-muted-foreground" />
    </Button>
  )
}

export const DefaultModelSelector: FC<DefaultModelSelectorProps> = ({
  model,
  providers,
  placeholder,
  compact,
  className,
  filter,
  isModelDisabled,
  includeAgentOnlyModels,
  noneOptionLabel,
  showSubscriptionOffers,
  forUtilityTask,
  offerFilter,
  onSelect,
  'aria-label': ariaLabel
}) => (
  <ModelSelector
    multiple={false}
    value={model}
    onSelect={onSelect}
    filter={filter}
    isModelDisabled={isModelDisabled}
    includeAgentOnlyModels={includeAgentOnlyModels}
    noneOptionLabel={noneOptionLabel}
    showSubscriptionOffers={showSubscriptionOffers}
    forUtilityTask={forUtilityTask}
    offerFilter={offerFilter}
    trigger={
      <ModelSelectorTriggerButton
        aria-label={ariaLabel}
        model={model}
        providers={providers}
        placeholder={placeholder}
        compact={compact}
        className={className}
      />
    }
  />
)
