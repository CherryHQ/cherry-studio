import { useId } from 'react'
import { useTranslation } from 'react-i18next'

import {
  ControlRow,
  FieldLegend,
  FieldSet,
  Label,
  RadioGroup,
  RadioGroupItem,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'

import { CHAT_ENDPOINT_LABEL_KEYS } from './ModelChatProtocolField'
import type { ModelChatEndpointType, ModelPurpose } from './modelPurpose'

interface ModelPurposeFieldsProps {
  purpose: ModelPurpose
  chatEndpointType: ModelChatEndpointType
  chatEndpointTypes: ModelChatEndpointType[]
  onPurposeChange: (purpose: ModelPurpose) => void
  onChatEndpointTypeChange: (endpointType: ModelChatEndpointType) => void
}

const PURPOSES: ModelPurpose[] = ['chat', 'image-generation', 'image-edit']

const PURPOSE_LABEL_KEYS: Record<ModelPurpose, { label: string; description: string }> = {
  chat: {
    label: 'settings.models.add.purpose.chat.label',
    description: 'settings.models.add.purpose.chat.description'
  },
  'image-generation': {
    label: 'settings.models.add.purpose.image_generation.label',
    description: 'settings.models.add.purpose.image_generation.description'
  },
  'image-edit': {
    label: 'settings.models.add.purpose.image_edit.label',
    description: 'settings.models.add.purpose.image_edit.description'
  }
}

export function ModelPurposeFields({
  purpose,
  chatEndpointType,
  chatEndpointTypes,
  onPurposeChange,
  onChatEndpointTypeChange
}: ModelPurposeFieldsProps) {
  const { t } = useTranslation()
  const uid = useId()
  const descriptionId = `${uid}-purpose-description`

  return (
    <FieldSet className="gap-2">
      <FieldLegend variant="label" className="mb-0 text-[13px] text-foreground">
        {t('settings.models.add.purpose.label')}
      </FieldLegend>
      <p id={descriptionId} className="text-xs text-muted-foreground">
        {t('settings.models.add.purpose.description')}
      </p>
      <RadioGroup
        value={purpose}
        aria-describedby={descriptionId}
        onValueChange={(value) => onPurposeChange(value as ModelPurpose)}>
        {PURPOSES.map((option) => {
          const optionId = `${uid}-${option}`
          const label = PURPOSE_LABEL_KEYS[option]
          return (
            <ControlRow
              key={option}
              htmlFor={optionId}
              className={cn(
                'min-h-10 gap-3 rounded-lg border border-border-subtle px-3 py-2.5 text-[13px] leading-snug font-medium select-none',
                'transition-[background-color,border-color,box-shadow] duration-150 hover:bg-accent',
                purpose === option && 'border-primary bg-accent'
              )}
              control={<RadioGroupItem id={optionId} value={option} />}>
              <span>
                <span className="block text-foreground">{t(label.label)}</span>
                <span className="mt-0.5 block text-xs font-normal text-foreground-tertiary">
                  {t(label.description)}
                </span>
              </span>
            </ControlRow>
          )
        })}
      </RadioGroup>

      {purpose === 'chat' && chatEndpointTypes.length > 1 && (
        <div className="mt-1 flex flex-col gap-2">
          <Label htmlFor={`${uid}-chat-protocol`} className="text-[13px] text-foreground">
            {t('settings.models.add.purpose.chat_protocol')}
          </Label>
          <Select
            value={chatEndpointType}
            onValueChange={(value) => onChatEndpointTypeChange(value as ModelChatEndpointType)}>
            <SelectTrigger id={`${uid}-chat-protocol`} className="min-h-10 w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {chatEndpointTypes.map((endpointType) => (
                <SelectItem key={endpointType} value={endpointType}>
                  {t(CHAT_ENDPOINT_LABEL_KEYS[endpointType])}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}
    </FieldSet>
  )
}
