import { useTranslation } from 'react-i18next'

import type { EndpointType } from '@shared/data/types/model'

import ProviderField from '../../primitives/ProviderField'
import { ModelEndpointTypeChips } from './ModelEndpointTypeChips'
import { ModelEndpointTypeSelect } from './ModelEndpointTypeSelect'

export function ModelEndpointField({
  value,
  onChange,
  control = 'select'
}: {
  value: readonly EndpointType[]
  onChange: (next: readonly EndpointType[]) => void
  control?: 'select' | 'chips'
}) {
  const { t } = useTranslation()
  return (
    <ProviderField title={t('settings.models.add.endpoint_type.label')}>
      <div data-testid="provider-settings-model-endpoint-type-field">
        {control === 'chips' ? (
          <ModelEndpointTypeChips value={value} onChange={onChange} />
        ) : (
          <ModelEndpointTypeSelect value={value} onChange={onChange} />
        )}
      </div>
    </ProviderField>
  )
}
