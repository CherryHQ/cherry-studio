import { useId } from 'react'
import { useTranslation } from 'react-i18next'

import { Label, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@cherrystudio/ui'
import ProviderField from '@renderer/pages/settings/ProviderSettings/primitives/ProviderField'
import { drawerClasses } from '@renderer/pages/settings/ProviderSettings/primitives/ProviderSettingsPrimitives'
import { ENDPOINT_TYPE } from '@shared/data/types/model'

import type { ModelChatEndpointType } from './modelPurpose'

export const CHAT_ENDPOINT_LABEL_KEYS: Record<ModelChatEndpointType, string> = {
  [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: 'settings.provider.more_endpoints.openai_chat',
  [ENDPOINT_TYPE.OPENAI_RESPONSES]: 'settings.provider.more_endpoints.openai_responses',
  [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: 'settings.provider.more_endpoints.anthropic',
  [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: 'settings.provider.more_endpoints.gemini'
}

export const DEFAULT_CHAT_ENDPOINT_VALUE = '__default__'

interface ModelChatProtocolFieldProps {
  value: ModelChatEndpointType | undefined
  options: ModelChatEndpointType[]
  layout?: 'vertical' | 'horizontal'
  onChange: (endpointType: ModelChatEndpointType | undefined) => void
}

export function ModelChatProtocolField({ value, options, layout = 'vertical', onChange }: ModelChatProtocolFieldProps) {
  const { t } = useTranslation()
  const uid = useId()
  const triggerId = `${uid}-chat-protocol`
  const labelId = `${uid}-chat-protocol-label`

  return (
    <ProviderField
      title={
        <Label id={labelId} htmlFor={triggerId} className="text-inherit leading-inherit font-inherit">
          {t('settings.models.add.purpose.chat_protocol')}
        </Label>
      }
      titleClassName={drawerClasses.fieldTitle}
      layout={layout}
      className={drawerClasses.field}>
      <div data-testid="provider-settings-model-chat-protocol-field">
        <Select
          value={value ?? DEFAULT_CHAT_ENDPOINT_VALUE}
          onValueChange={(next) =>
            onChange(next === DEFAULT_CHAT_ENDPOINT_VALUE ? undefined : (next as ModelChatEndpointType))
          }>
          <SelectTrigger id={triggerId} aria-labelledby={labelId} className="min-h-10 w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={DEFAULT_CHAT_ENDPOINT_VALUE}>{t('common.default')}</SelectItem>
            {options.map((endpointType) => (
              <SelectItem key={endpointType} value={endpointType}>
                {t(CHAT_ENDPOINT_LABEL_KEYS[endpointType])}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </ProviderField>
  )
}
