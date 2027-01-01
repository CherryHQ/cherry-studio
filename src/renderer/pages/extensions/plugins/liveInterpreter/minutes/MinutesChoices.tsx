import type { TFunction } from 'i18next'
import { Cloud, ShieldCheck, TriangleAlert } from 'lucide-react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  InfoTooltip,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea
} from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { DefaultModelSelector } from '@renderer/components/DefaultModelSelector'
import { useDefaultModel, useModelById } from '@renderer/hooks/useModel'
import { useProviders } from '@renderer/hooks/useProvider'
import { appLanguageOptions } from '@renderer/i18n/languages'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
import { cn } from '@renderer/utils/style'
import {
  MINUTES_REQUEST_MAX_LENGTH,
  MINUTES_TEMPLATE_SECTIONS,
  type MinutesReceiver,
  type MinutesVersion
} from '@shared/ai/interpretationMinutes'
import type { InterpretationMinutesOptions } from '@shared/data/preference/preferenceTypes'
import type { Model, UniqueModelId } from '@shared/data/types/model'
import { isNonChatModel } from '@shared/utils/model'

import { ClickableIconTooltip } from '../../ClickableIconTooltip'
import { MODEL_PROBLEMS, refusalText } from './minutesProblems'
import type { ReceiverAnswer } from './useMinutes'

const logger = loggerService.withContext('LiveInterpreterMinutes')
const AS_SPOKEN = 'spoken'

/** Who wrote minutes or is writing them, and where the text went. */
export const writtenBy = (t: TFunction, { place, modelName, serviceName }: MinutesVersion['writer']) =>
  place === 'local'
    ? t('interpretation.minutes.written_here', { model: modelName })
    : t('interpretation.minutes.written_there', { model: modelName, service: serviceName })

const canWrite = (model: Model) => !isNonChatModel(model)

/** What minutes are asked for. Every place that offers it changes the same setting. */
export function useMinutesOptions() {
  const [options, save] = usePreference('feature.interpretation.minutes.options')
  const change = (change: Partial<InterpretationMinutesOptions>) => {
    const next = { ...options, ...change }
    // Another template can lack every section that was left.
    const nothingLeft = MINUTES_TEMPLATE_SECTIONS[next.template].every((section) => next.without?.includes(section))
    save(nothingLeft ? { ...next, without: [] } : next).catch((error: unknown) =>
      logger.error('Failed to save what minutes are asked for', error as Error)
    )
  }
  return [options, change] as const
}

/** Cherry's default model unless another one is chosen. `onChange` comes once it is saved. */
export function MinutesModelPicker({ label, onChange }: { readonly label: string; readonly onChange: () => void }) {
  const { t } = useTranslation()
  const [modelId, save] = usePreference('feature.interpretation.minutes.model_id')
  const { model } = useModelById(modelId as UniqueModelId | null)
  const { defaultModel } = useDefaultModel()
  const { providers } = useProviders({ enabled: true })
  const byDefault = defaultModel
    ? t('interpretation.minutes.default_model', { model: defaultModel.name })
    : t('interpretation.minutes.default_model_missing')

  const choose = async (chosen: Model | undefined) => {
    try {
      await save(chosen?.id ?? null)
      onChange()
    } catch (error) {
      logger.error('Failed to save the model for minutes', error as Error)
    }
  }

  return (
    <div role="group" aria-label={label} className="flex min-w-0">
      <DefaultModelSelector
        model={model}
        providers={providers}
        placeholder={byDefault}
        noneOptionLabel={byDefault}
        filter={canWrite}
        onSelect={(chosen) => void choose(chosen)}
      />
    </div>
  )
}

interface LanguagePickerProps {
  readonly label: string
  readonly value: string | null
  readonly onChange: (language: string | null) => void
}

export function MinutesLanguagePicker({ label, value, onChange }: LanguagePickerProps) {
  const { t } = useTranslation()
  return (
    <Select value={value ?? AS_SPOKEN} onValueChange={(next) => onChange(next === AS_SPOKEN ? null : next)}>
      <SelectTrigger size="sm" aria-label={label} className="w-full">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={AS_SPOKEN}>{t('interpretation.minutes.language_spoken')}</SelectItem>
        {appLanguageOptions.map(({ value: language, label: name }) => (
          <SelectItem key={language} value={language}>
            <span lang={language}>{name}</span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

/** What the template "custom" adds. Saved when someone leaves the field. */
export function MinutesRequestField({
  value,
  onChange
}: {
  readonly value: string
  readonly onChange: (next: string) => void
}) {
  const { t } = useTranslation()
  return (
    <Textarea.Input
      key={value}
      defaultValue={value}
      rows={3}
      maxLength={MINUTES_REQUEST_MAX_LENGTH}
      aria-label={t('interpretation.minutes.request')}
      placeholder={t('interpretation.minutes.request_placeholder')}
      onBlur={({ target }) => target.value !== value && onChange(target.value)}
    />
  )
}

function Line({ icon: Icon, tone, children }: { icon: typeof Cloud; tone?: 'warning'; children: ReactNode }) {
  return (
    <p
      role="status"
      className={cn(
        'flex items-start gap-2 rounded-lg bg-accent/50 px-3 py-2 text-xs leading-5',
        tone && 'bg-warning-subtle text-warning-subtle-foreground'
      )}>
      <Icon aria-hidden className="mt-0.5 size-4 shrink-0" />
      <span className="min-w-0 flex-1 [&_button]:align-[-2px]">{children}</span>
    </p>
  )
}

interface ReceiverLineProps {
  readonly answer?: ReceiverAnswer
  /** The speech was recognized on this computer, so people may think that its text stays there, too. */
  readonly recognizedHere?: boolean
}

/** Where the text goes, or what is missing and where to set it up. */
export function ReceiverLine({ answer, recognizedHere }: ReceiverLineProps) {
  const { t } = useTranslation()
  if (!answer) return null
  const { receiver, problem } = answer
  if (!receiver) {
    return (
      <Line icon={TriangleAlert} tone="warning">
        {refusalText(t, problem ?? 'failed')}{' '}
        {problem && problem in MODEL_PROBLEMS && (
          <Button
            variant="link"
            size="sm"
            className="h-auto p-0 text-xs underline"
            onClick={() => openSettingsTab('/settings/provider')}>
            {t('interpretation.minutes.open_providers')}
          </Button>
        )}
      </Line>
    )
  }
  const { place, serviceName, modelName, address } = receiver
  return (
    <Line icon={place === 'local' ? ShieldCheck : Cloud}>
      {place === 'local'
        ? t('interpretation.minutes.stays_here')
        : [
            recognizedHere && t('interpretation.minutes.recognized_here'),
            t('interpretation.minutes.goes_to', { service: serviceName })
          ]
            .filter(Boolean)
            .join(' ')}{' '}
      <ClickableIconTooltip icon={InfoTooltip} content={[modelName, address].filter(Boolean).join(' · ')} />
    </Line>
  )
}

/** The name of the button says who gets the text, until somebody has agreed to that service. */
export const writeLabel = (t: TFunction, receiver: MinutesReceiver | undefined) =>
  receiver && !receiver.confirmed
    ? t('interpretation.minutes.write_to', { service: receiver.serviceName })
    : t('interpretation.minutes.write')
