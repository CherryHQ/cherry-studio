import { Check } from 'lucide-react'
import type { Ref } from 'react'
import { useTranslation } from 'react-i18next'

import { Input } from '@cherrystudio/ui'
import CopyIcon from '@renderer/components/icons/CopyIcon'
import { cn } from '@renderer/utils/style'

import { useCopyToClipboard } from '../hooks/useCopyToClipboard'
import ProviderField from './ProviderField'
import { drawerClasses, fieldClasses } from './ProviderSettingsPrimitives'

export interface ModelIdentityFieldsProps {
  values: { modelId: string; name: string; group: string }
  showRequiredIndicator?: boolean
  layout?: 'vertical' | 'horizontal'
  modelIdDisabled?: boolean
  modelIdAutoFocus?: boolean
  modelIdInputRef?: Ref<HTMLInputElement>
  modelIdError?: string
  onModelIdChange?: (value: string) => void
  onNameChange: (value: string) => void
  onNameBlur?: () => void
  onGroupChange: (value: string) => void
  onGroupBlur?: () => void
}

export function ModelIdentityFields({
  values,
  showRequiredIndicator = false,
  layout = 'vertical',
  modelIdDisabled = false,
  modelIdAutoFocus = false,
  modelIdInputRef,
  modelIdError,
  onModelIdChange,
  onNameChange,
  onNameBlur,
  onGroupChange,
  onGroupBlur
}: ModelIdentityFieldsProps) {
  const { t } = useTranslation()
  const [copied, copyModelId] = useCopyToClipboard()

  return (
    <>
      <ProviderField
        title={
          showRequiredIndicator ? (
            <span className="inline-flex items-baseline gap-1">
              <span>{t('settings.models.add.model_id.label')}</span>
              <span aria-hidden className="text-destructive">
                *
              </span>
            </span>
          ) : (
            t('settings.models.add.model_id.label')
          )
        }
        titleClassName={drawerClasses.fieldTitle}
        layout={layout}
        className={drawerClasses.field}
        help={modelIdError ? <div className={drawerClasses.errorText}>{modelIdError}</div> : null}>
        <div className={drawerClasses.valueRow}>
          <Input
            autoFocus={modelIdAutoFocus}
            ref={modelIdInputRef}
            required
            spellCheck={false}
            maxLength={200}
            aria-label={t('settings.models.add.model_id.label')}
            value={values.modelId}
            readOnly={modelIdDisabled}
            aria-readonly={modelIdDisabled}
            aria-invalid={Boolean(modelIdError)}
            placeholder={t('settings.models.add.model_id.placeholder')}
            className={cn(drawerClasses.input, modelIdDisabled && drawerClasses.inputDisabled)}
            onChange={(event) => onModelIdChange?.(event.target.value)}
          />
          {modelIdDisabled && (
            <button
              type="button"
              aria-label={t('common.copy')}
              className={fieldClasses.inputActionButton}
              onClick={() => void copyModelId(values.modelId)}>
              {copied ? <Check size={14} className="text-success" /> : <CopyIcon size={14} />}
            </button>
          )}
        </div>
      </ProviderField>

      <ProviderField
        title={t('settings.models.add.model_name.label')}
        titleClassName={drawerClasses.fieldTitle}
        layout={layout}
        className={drawerClasses.field}>
        <Input
          spellCheck={false}
          aria-label={t('settings.models.add.model_name.label')}
          value={values.name}
          placeholder={t('settings.models.add.model_name.placeholder')}
          className={drawerClasses.input}
          onChange={(event) => onNameChange(event.target.value)}
          onBlur={onNameBlur}
        />
      </ProviderField>

      <ProviderField
        title={t('settings.models.add.group_name.label')}
        titleClassName={drawerClasses.fieldTitle}
        layout={layout}
        className={drawerClasses.field}>
        <Input
          spellCheck={false}
          aria-label={t('settings.models.add.group_name.label')}
          value={values.group}
          placeholder={t('settings.models.add.group_name.placeholder')}
          className={drawerClasses.input}
          onChange={(event) => onGroupChange(event.target.value)}
          onBlur={onGroupBlur}
        />
      </ProviderField>
    </>
  )
}
