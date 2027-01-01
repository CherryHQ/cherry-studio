import { Sparkles } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@cherrystudio/ui'
import { MINUTES_TEMPLATE_SECTIONS, type MinutesTemplate } from '@shared/ai/interpretationMinutes'

import {
  MinutesLanguagePicker,
  MinutesModelPicker,
  MinutesRequestField,
  ReceiverLine,
  useMinutesOptions,
  writeLabel
} from './MinutesChoices'
import { TEMPLATE_LABELS } from './minutesText'
import type { ReceiverAnswer } from './useMinutes'

const TEMPLATES = Object.keys(MINUTES_TEMPLATE_SECTIONS) as MinutesTemplate[]

interface Props {
  readonly answer?: ReceiverAnswer
  readonly recognizedHere: boolean
  /** Above the button, for example what would be lost. */
  readonly notice?: ReactNode
  readonly cancel?: ReactNode
  /** Resolves once the run has begun or was refused. */
  readonly onWrite: () => Promise<unknown>
}

/** What is written, by which model, and where the text goes. Nothing is sent before the button. */
export function MinutesForm({ answer, recognizedHere, notice, cancel, onWrite }: Props) {
  const { t } = useTranslation()
  const [options, change] = useMinutesOptions()
  const [starting, setStarting] = useState(false)
  const row = (label: string, control: ReactNode) => (
    <div className="flex items-center justify-between gap-4 text-sm">
      <span className="shrink-0">{label}</span>
      <div className="w-3/5 max-w-72 min-w-0">{control}</div>
    </div>
  )

  const write = async () => {
    setStarting(true)
    await onWrite().finally(() => setStarting(false))
  }

  return (
    <div className="space-y-3">
      {row(t('common.model'), <MinutesModelPicker label={t('common.model')} onChange={() => answer?.refresh()} />)}
      {row(
        t('interpretation.minutes.template_label'),
        <Select
          value={options.template}
          onValueChange={(template) => change({ template: template as MinutesTemplate })}>
          <SelectTrigger size="sm" aria-label={t('interpretation.minutes.template_label')} className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {TEMPLATES.map((template) => (
              <SelectItem key={template} value={template}>
                {t(TEMPLATE_LABELS[template])}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
      {options.template === 'custom' && (
        <MinutesRequestField value={options.request ?? ''} onChange={(request) => change({ request })} />
      )}
      {row(
        t('common.language'),
        <MinutesLanguagePicker
          label={t('common.language')}
          value={options.language}
          onChange={(language) => change({ language })}
        />
      )}
      <ReceiverLine answer={answer} recognizedHere={recognizedHere} />
      {notice}
      <div className="flex justify-end gap-2">
        {cancel}
        <Button size="sm" disabled={!answer?.receiver} loading={starting} onClick={() => void write()}>
          <Sparkles aria-hidden className="size-3.5" />
          {writeLabel(t, answer?.receiver)}
        </Button>
      </div>
    </div>
  )
}
