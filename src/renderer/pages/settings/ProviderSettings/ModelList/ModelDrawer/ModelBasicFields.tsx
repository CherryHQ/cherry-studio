import { useTranslation } from 'react-i18next'

import { ModelIdentityFields, type ModelIdentityFieldsProps } from '../../primitives/ModelIdentityFields'
import ProviderField from '../../primitives/ProviderField'
import { drawerClasses } from '../../primitives/ProviderSettingsPrimitives'
import { ModelEndpointTypeChips } from './ModelEndpointTypeChips'
import { ModelEndpointTypeSelect } from './ModelEndpointTypeSelect'
import type { ModelBasicFormState, ModelDrawerEndpointType } from './types'

interface ModelBasicFieldsProps extends ModelIdentityFieldsProps {
  values: ModelBasicFormState
  showEndpointType: boolean
  endpointTypeControl?: 'select' | 'chips'
  endpointTypeError?: string
  onEndpointTypesChange: (next: readonly ModelDrawerEndpointType[]) => void
}

export function ModelBasicFields({
  values,
  showEndpointType,
  endpointTypeControl = 'select',
  endpointTypeError,
  onEndpointTypesChange,
  ...identityProps
}: ModelBasicFieldsProps) {
  const { t } = useTranslation()
  return (
    <>
      <ModelIdentityFields values={values} {...identityProps} />
      {showEndpointType && (
        <ProviderField
          title={t('settings.models.add.endpoint_type.label')}
          titleClassName={drawerClasses.fieldTitle}
          layout={identityProps.layout ?? 'vertical'}
          className={drawerClasses.field}
          help={endpointTypeError ? <div className={drawerClasses.errorText}>{endpointTypeError}</div> : null}>
          <div data-testid="provider-settings-model-endpoint-type-field">
            {endpointTypeControl === 'chips' ? (
              <ModelEndpointTypeChips value={values.endpointTypes ?? []} onChange={onEndpointTypesChange} />
            ) : (
              <ModelEndpointTypeSelect value={values.endpointTypes ?? []} onChange={onEndpointTypesChange} />
            )}
          </div>
        </ProviderField>
      )}
    </>
  )
}
