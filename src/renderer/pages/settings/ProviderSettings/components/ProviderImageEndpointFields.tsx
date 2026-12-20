import { useId } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Field,
  FieldError,
  FieldLabel,
  HelpTooltip,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@cherrystudio/ui'

import type { ProviderImageEndpointDraft, ProviderImageEndpointDraftField } from '../utils/providerImageEndpoints'

interface ProviderImageEndpointFieldsProps {
  value: ProviderImageEndpointDraft
  invalidField?: ProviderImageEndpointDraftField | null
  /** False when the provider's image adapter cannot honor the dialect (`AiService` only activates JSON for `openai-compatible`). */
  imageEditDialectSupported?: boolean
  onChange: (value: ProviderImageEndpointDraft) => void
}

export function ProviderImageEndpointFields({
  value,
  invalidField,
  imageEditDialectSupported = true,
  onChange
}: ProviderImageEndpointFieldsProps) {
  const { t } = useTranslation()
  const uid = useId()
  const generationInputId = `${uid}-image-generation-base-url`
  const generationHelpId = `${uid}-image-generation-base-url-help`
  const generationErrorId = `${uid}-image-generation-base-url-error`
  const editInputId = `${uid}-image-edit-base-url`
  const editHelpId = `${uid}-image-edit-base-url-help`
  const editErrorId = `${uid}-image-edit-base-url-error`
  const editDialectId = `${uid}-image-edit-dialect`
  const editDialectHelpId = `${uid}-image-edit-dialect-help`
  const editDialectHelp = imageEditDialectSupported
    ? t('settings.provider.image_endpoints.image_edit_dialect.help')
    : t('settings.provider.image_endpoints.image_edit_dialect.unsupported')

  return (
    <div className="flex flex-col gap-4">
      <Field className="gap-2">
        <div className="flex items-center gap-1.5">
          <FieldLabel htmlFor={generationInputId} className="text-[13px] text-foreground">
            {t('settings.provider.image_endpoints.image_generation_base_url.label')}
            <span id={generationHelpId} className="sr-only">
              {t('settings.provider.image_endpoints.image_generation_base_url.help')}
            </span>
          </FieldLabel>
          <HelpTooltip content={t('settings.provider.image_endpoints.image_generation_base_url.help')} />
        </div>
        <Input
          id={generationInputId}
          value={value.imageGenerationBaseUrl}
          placeholder={t('settings.provider.base_url.placeholder')}
          aria-invalid={invalidField === 'imageGenerationBaseUrl'}
          aria-describedby={invalidField === 'imageGenerationBaseUrl' ? generationErrorId : generationHelpId}
          onChange={(event) => onChange({ ...value, imageGenerationBaseUrl: event.target.value })}
        />
        <FieldError
          id={generationErrorId}
          className="text-xs"
          errors={
            invalidField === 'imageGenerationBaseUrl'
              ? [{ message: t('settings.provider.base_url.invalid') }]
              : undefined
          }
        />
      </Field>
      <Field className="gap-2">
        <div className="flex items-center gap-1.5">
          <FieldLabel htmlFor={editInputId} className="text-[13px] text-foreground">
            {t('settings.provider.image_endpoints.image_edit_base_url.label')}
            <span id={editHelpId} className="sr-only">
              {t('settings.provider.image_endpoints.image_edit_base_url.help')}
            </span>
          </FieldLabel>
          <HelpTooltip content={t('settings.provider.image_endpoints.image_edit_base_url.help')} />
        </div>
        <Input
          id={editInputId}
          value={value.imageEditBaseUrl}
          placeholder={t('settings.provider.base_url.placeholder')}
          aria-invalid={invalidField === 'imageEditBaseUrl'}
          aria-describedby={invalidField === 'imageEditBaseUrl' ? editErrorId : editHelpId}
          onChange={(event) => onChange({ ...value, imageEditBaseUrl: event.target.value })}
        />
        <FieldError
          id={editErrorId}
          className="text-xs"
          errors={
            invalidField === 'imageEditBaseUrl' ? [{ message: t('settings.provider.base_url.invalid') }] : undefined
          }
        />
      </Field>
      <Field className="gap-2">
        <div className="flex items-center gap-1.5">
          <FieldLabel htmlFor={editDialectId} className="text-[13px] text-foreground">
            {t('settings.provider.image_endpoints.image_edit_dialect.label')}
            <span id={editDialectHelpId} className="sr-only">
              {editDialectHelp}
            </span>
          </FieldLabel>
          <HelpTooltip content={editDialectHelp} />
        </div>
        <Select
          value={value.imageEditDialect}
          onValueChange={(dialect) =>
            onChange({ ...value, imageEditDialect: dialect as typeof value.imageEditDialect })
          }>
          <SelectTrigger id={editDialectId} aria-describedby={editDialectHelpId} className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="openai-multipart">
              {t('settings.provider.image_endpoints.image_edit_dialect.openai_multipart')}
            </SelectItem>
            {/* Only the JSON option is gated: disabling the whole select would
                strand a provider that already persisted `json-images` with no
                way back to multipart. */}
            <SelectItem value="json-images" disabled={!imageEditDialectSupported}>
              {t('settings.provider.image_endpoints.image_edit_dialect.json_images')}
            </SelectItem>
          </SelectContent>
        </Select>
      </Field>
    </div>
  )
}
