import type { UseFormReturn } from 'react-hook-form'
import { useTranslation } from 'react-i18next'

import { FormControl, FormField, FormItem, FormLabel, FormMessage, Input, Textarea } from '@cherrystudio/ui'
import type { ModelSelectorFilter } from '@renderer/components/ModelSelector'

import type { ResourceCreateWizardFormValues, ResourceCreateWizardKind } from '../types'
import { CreateModelField } from './BasicInfoStep'
import { CreateAvatarPicker } from './CreateAvatarPicker'

const ENTRY_LABEL_CLASS = 'font-semibold text-[15px] text-foreground leading-[22px]'

type AutoCreateEntryProps = {
  kind: ResourceCreateWizardKind
  form: UseFormReturn<ResourceCreateWizardFormValues>
  portalContainer: HTMLElement | null
  fallbackAvatar: string
  modelFilter?: ModelSelectorFilter
  includeAgentOnlyModels: boolean
  /** Locks the fields while the resource is being created. */
  disabled: boolean
  onImagePendingChange: (pending: boolean) => void
  onSettingsNavigate?: (navigate: () => void) => void
}

/**
 * First page of the create flow. The name is required; the instructions (the `description` field)
 * are optional and can be seeded from quick-fill example chips. "Manual configure" keeps both as
 * typed, and "Auto create" turns them into a full configuration.
 */
export function AutoCreateEntry({
  kind,
  form,
  portalContainer,
  fallbackAvatar,
  modelFilter,
  includeAgentOnlyModels,
  disabled,
  onImagePendingChange,
  onSettingsNavigate
}: AutoCreateEntryProps) {
  const { t } = useTranslation()

  return (
    <fieldset disabled={disabled} className="m-0 flex min-w-0 flex-col gap-5 border-0 p-0">
      <div className="flex items-start gap-3">
        <div className="shrink-0">
          <CreateAvatarPicker
            form={form}
            size="entry"
            fallbackAvatar={fallbackAvatar}
            portalContainer={portalContainer}
            avatarClassName="rounded-[14px] bg-[#fffaf0] dark:bg-muted/60"
            disabled={disabled}
            onPendingChange={onImagePendingChange}
          />
        </div>
        <div className="min-w-0 flex-1">
          <FormField
            control={form.control}
            name="name"
            rules={{ validate: (value) => value.trim().length > 0 || t('common.required_field') }}
            render={({ field }) => (
              <FormItem className="gap-1.5 space-y-0">
                <FormLabel className={ENTRY_LABEL_CLASS}>
                  {kind === 'agent'
                    ? t('library.config.dialogs.create.auto.agent_name_label')
                    : t('library.config.dialogs.create.auto.assistant_name_label')}
                </FormLabel>
                <FormControl>
                  <Input
                    {...field}
                    className="h-[42px] rounded-[10px] px-3.5 text-sm"
                    placeholder={
                      kind === 'agent'
                        ? t('library.config.dialogs.create.auto.agent_name_placeholder')
                        : t('library.config.dialogs.create.auto.assistant_name_placeholder')
                    }
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
        </div>
      </div>

      <FormField
        control={form.control}
        name="description"
        render={({ field }) => (
          <FormItem className="gap-1.5 space-y-0">
            <div className="flex items-center gap-1">
              <FormLabel className={ENTRY_LABEL_CLASS}>
                {t('library.config.dialogs.create.auto.instructions_label')}
              </FormLabel>
              <span className="font-normal text-[15px] text-muted-foreground leading-[22px]">
                {t('library.config.dialogs.create.auto.optional')}
              </span>
            </div>
            <FormControl>
              <Textarea.Input
                value={field.value}
                rows={3}
                placeholder={
                  kind === 'agent'
                    ? t('library.config.dialogs.create.auto.agent_purpose_placeholder')
                    : t('library.config.dialogs.create.auto.assistant_purpose_placeholder')
                }
                onValueChange={field.onChange}
                className="min-h-[84px] resize-none rounded-[11px] px-3.5 py-3 text-sm"
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />

      <CreateModelField
        form={form}
        portalContainer={portalContainer}
        modelFilter={modelFilter}
        includeAgentOnlyModels={includeAgentOnlyModels}
        onSettingsNavigate={onSettingsNavigate}
        labelClassName={ENTRY_LABEL_CLASS}
        itemClassName="gap-1.5 space-y-0"
        triggerClassName="h-[42px] rounded-[10px] border border-input bg-background px-3.5 text-sm hover:bg-accent/50 aria-expanded:bg-accent/50"
      />
    </fieldset>
  )
}
