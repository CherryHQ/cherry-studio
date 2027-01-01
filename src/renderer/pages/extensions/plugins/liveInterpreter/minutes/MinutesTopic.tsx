import { isEqual } from 'es-toolkit'
import { Pencil } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Checkbox, ControlRow, Switch } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import { popup } from '@renderer/services/popup'
import { cn } from '@renderer/utils/style'
import { MINUTES_TEMPLATE_SECTIONS, type MinutesSection, type MinutesTemplate } from '@shared/ai/interpretationMinutes'
import { DefaultPreferences } from '@shared/data/preference/preferenceSchemas'

import { Setting, SettingPanel } from '../Setting'
import {
  MinutesLanguagePicker,
  MinutesModelPicker,
  MinutesRequestField,
  ReceiverLine,
  useMinutesOptions
} from './MinutesChoices'
import { sectionLabel, TEMPLATE_LABELS } from './minutesText'
import { useMinutesReceiver } from './useMinutes'
import { useAgreedRequests } from './useMinutesRequests'

const logger = loggerService.withContext('LiveInterpreterMinutes')
const USUAL = DefaultPreferences.default['feature.interpretation.minutes.options']
const TEMPLATES = Object.keys(MINUTES_TEMPLATE_SECTIONS) as MinutesTemplate[]

type Options = ReturnType<typeof useMinutesOptions>
interface OptionsProps {
  readonly options: Options[0]
  readonly change: Options[1]
}

/** What minutes contain, who writes them, and whether they are written without asking. */
export function MinutesTopic() {
  const { t } = useTranslation()
  const [options, change] = useMinutesOptions()
  const [modelId, saveModel] = usePreference('feature.interpretation.minutes.model_id')
  const answer = useMinutesReceiver()
  const language = t('common.language')
  const model = t('common.model')

  return (
    <div className="space-y-3">
      <SettingPanel title={t('interpretation.minutes.content')} hint={t('interpretation.minutes.content_hint')}>
        <div className="grid items-start gap-5 @2xl/settings:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)]">
          <Sheet options={options} change={change} />
          <div className="min-w-0 space-y-1">
            <Templates options={options} change={change} />
            {options.template === 'custom' && (
              <div className="py-1">
                <MinutesRequestField value={options.request ?? ''} onChange={(request) => change({ request })} />
              </div>
            )}
            <Setting
              label={language}
              onReset={options.language === USUAL.language ? undefined : () => change({ language: USUAL.language })}>
              <div className="w-52">
                <MinutesLanguagePicker
                  label={language}
                  value={options.language}
                  onChange={(next) => change({ language: next })}
                />
              </div>
            </Setting>
          </div>
        </div>
      </SettingPanel>
      <SettingPanel title={t('interpretation.minutes.writing_settings')}>
        <Setting
          label={model}
          onReset={
            modelId === null
              ? undefined
              : () =>
                  void saveModel(null).catch((error: unknown) =>
                    logger.error('Failed to save the model for minutes', error as Error)
                  )
          }>
          <MinutesModelPicker label={model} onChange={() => answer?.refresh()} />
        </Setting>
        <div className="my-1">
          <ReceiverLine answer={answer} />
        </div>
        <Automatic answer={answer} />
      </SettingPanel>
    </div>
  )
}

/** The minutes in outline. People take a section out where it would stand. */
function Sheet({ options: { template, without = [] }, change }: OptionsProps) {
  const { t } = useTranslation()
  const sections = MINUTES_TEMPLATE_SECTIONS[template]
  const left = sections.filter((section) => !without.includes(section))
  return (
    <div
      role="group"
      aria-label={t('interpretation.minutes.sections')}
      className="min-w-0 space-y-1 rounded-lg border border-border-subtle bg-background p-3">
      {sections.map((section) => {
        const checked = left.includes(section)
        return (
          <ControlRow
            key={section}
            className={cn('rounded-md p-1.5 hover:bg-accent', !checked && 'opacity-60')}
            control={
              <Checkbox
                size="sm"
                checked={checked}
                // Minutes without any section would be empty.
                disabled={checked && left.length === 1}
                onCheckedChange={(next) =>
                  change({ without: next ? without.filter((other) => other !== section) : [...without, section] })
                }
              />
            }>
            <span className="min-w-0 flex-1">
              <span className="block">{sectionLabel(t, template, section)}</span>
              <Lines section={section} className="mt-1.5" />
            </span>
          </ControlRow>
        )
      })}
    </div>
  )
}

const LINE_WIDTHS = {
  summary: 'w-full',
  topics: 'w-4/5',
  decisions: 'w-3/5',
  tasks: 'w-2/3',
  questions: 'w-1/2'
} as const satisfies Record<MinutesSection, string>

/** Stands for the text of a section. */
function Lines({ section, className }: { readonly section: MinutesSection; readonly className?: string }) {
  return (
    <span aria-hidden className={cn('flex items-center gap-1', className)}>
      {section === 'tasks' && <span className="size-1.5 shrink-0 rounded-[1px] border border-muted-foreground/60" />}
      <span className={cn('block h-[3px] rounded-full bg-muted-foreground/25', LINE_WIDTHS[section])} />
    </span>
  )
}

function Templates({ options, change }: OptionsProps) {
  const { t } = useTranslation()
  const label = t('interpretation.minutes.template_label')
  const isUsual = options.template === USUAL.template && isEqual(options.without ?? [], USUAL.without ?? [])
  return (
    <>
      <Setting
        label={label}
        onReset={isUsual ? undefined : () => change({ template: USUAL.template, without: USUAL.without })}>
        {null}
      </Setting>
      <div role="radiogroup" aria-label={label} className="flex flex-wrap gap-1.5">
        {TEMPLATES.map((template) => (
          <label key={template} className="max-w-28 min-w-18 shrink-0 grow cursor-pointer">
            <input
              type="radio"
              name="interpreter-minutes-template"
              className="peer sr-only"
              checked={options.template === template}
              onChange={() => change({ template })}
            />
            <span className="block rounded-lg border border-border-subtle px-1.5 pt-2 pb-1 text-center text-xs text-muted-foreground peer-checked:border-foreground peer-checked:text-foreground peer-focus-visible:ring-[3px] peer-focus-visible:ring-ring/50">
              <span aria-hidden className="flex h-9 flex-col justify-center gap-1 px-1">
                {template === 'custom' ? (
                  <Pencil className="mx-auto size-4" />
                ) : (
                  MINUTES_TEMPLATE_SECTIONS[template].map((section) => <Lines key={section} section={section} />)
                )}
              </span>
              <span className="block truncate pt-1 leading-5">{t(TEMPLATE_LABELS[template])}</span>
            </span>
          </label>
        ))}
      </div>
    </>
  )
}

/** Off until somebody has agreed to where every session will go. */
function Automatic({ answer }: { readonly answer: ReturnType<typeof useMinutesReceiver> }) {
  const { t } = useTranslation()
  const [automatic, save] = usePreference('feature.interpretation.minutes.auto')
  const { withConsent } = useAgreedRequests(answer)
  const label = t('interpretation.minutes.automatic')
  const receiver = answer?.receiver

  const turnOn = async () => {
    const agreed =
      receiver?.confirmed ||
      (await popup.confirm({
        title: t('interpretation.minutes.automatic_question'),
        content: t('interpretation.minutes.automatic_consent', { service: receiver?.serviceName }),
        okText: t('interpretation.minutes.automatic_agree')
      }))
    if (agreed) await withConsent((agreement) => ipcApi.request('ai.interpretation.minutes.allow_automatic', agreement))
  }
  const turnOff = () =>
    save(false).catch((error: unknown) => logger.error('Failed to turn automatic minutes off', error as Error))

  return (
    <Setting label={label} hint={t('interpretation.minutes.automatic_hint')}>
      <Switch
        size="sm"
        aria-label={label}
        checked={automatic}
        disabled={!automatic && !receiver}
        onCheckedChange={(on) => void (on ? turnOn() : turnOff())}
      />
    </Setting>
  )
}
