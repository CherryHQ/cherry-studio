import {
  ArrowUpRight,
  Cloud,
  Coins,
  Languages,
  Laptop,
  LoaderCircle,
  Lock,
  MessageSquareText,
  TriangleAlert,
  Wifi
} from 'lucide-react'
import { type ReactNode, useId } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { providerSettings, TRANSLATION_MODEL_SETTINGS } from '@renderer/components/interpretation/captionErrors'
import { engineName } from '@renderer/components/interpretation/engineName'
import { receiversText } from '@renderer/components/interpretation/receivers'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
import type { InterpretationEngineInfo, InterpretationModelChoice } from '@shared/ai/interpretation'

import { EngineModels } from './EngineModels'
import { engineLanguages, engineOffer, engineProblem } from './interpreterSetup'
import { useLanguageList } from './LanguagePairPicker'
import { useProblemText } from './problemText'
import { RadioDot } from './RadioDot'
import { SettingPanel } from './Setting'
import { SettingsButton } from './SettingsButton'
import type { InterpreterSetup } from './useInterpreterSetup'

/** The engines side by side, with what tells them apart, and the models of the chosen one. */
export function EngineCards({
  setup: { engines, engine, models, modelsOf, chooseEngine }
}: {
  readonly setup: InterpreterSetup
}) {
  const { t } = useTranslation()
  if (!engines) return null
  // Choosing helps only if something fits both steps of the engine.
  const choosable = (['recognition', 'translation'] as const).every((role) =>
    models.some((model) => model.role === role)
  )
  const { offered, services } = engineOffer(engines, engine?.id)

  return (
    <SettingPanel
      title={t('interpretation.settings.engine')}
      hint={t('interpretation.settings.engine_hint')}
      action={
        models.length > 0 && (
          <Button
            variant="ghost"
            size="sm"
            className="-mr-2.5 text-muted-foreground"
            onClick={() => openSettingsTab('/settings/local-models')}>
            {t('interpretation.settings.manage_models')}
            <ArrowUpRight aria-hidden className="size-3.5" />
          </Button>
        )
      }>
      {engines.length ? (
        <div className="grid gap-3 @2xl/settings:grid-cols-2">
          {offered.map((info) => (
            <EngineCard
              key={info.id}
              engine={info}
              models={modelsOf(info.id)}
              checked={info.id === engine?.id}
              onChoose={() => chooseEngine(info.id)}
            />
          ))}
          {services.length > 0 && <CloudSetup services={services} />}
        </div>
      ) : (
        <p className="flex h-16 items-center rounded-lg border border-dashed border-border px-3 text-sm text-muted-foreground">
          {t('interpretation.settings.no_engine')}
        </p>
      )}
      {choosable && <EngineModels models={models} />}
    </SettingPanel>
  )
}

interface CardProps {
  readonly engine: InterpretationEngineInfo
  readonly models: readonly InterpretationModelChoice[]
  readonly checked: boolean
  readonly onChoose: () => void
}

function EngineCard({ engine, models, checked, onChoose }: CardProps) {
  const { t } = useTranslation()
  const listLanguages = useLanguageList()
  const problemText = useProblemText(models)
  const Icon = engine.kind === 'cloud' ? Cloud : Laptop
  const problem = engineProblem(engine)
  const translator = engine.kind === 'cloud' ? engine.translator : undefined
  const usesTranslator = translator !== undefined || engine.status === 'needs-translation-model'
  const costKey = !usesTranslator
    ? 'interpretation.settings.cost_cloud'
    : translator?.local
      ? 'interpretation.settings.cost_recognition'
      : 'interpretation.settings.cost_separate'
  const privacyId = useId()
  return (
    <label className="group relative min-w-0 cursor-pointer has-disabled:cursor-not-allowed has-disabled:opacity-60">
      <input
        type="radio"
        name="interpreter-engine"
        className="peer sr-only"
        aria-label={engineName(engine, t)}
        // Two engines of one service have the same name.
        aria-describedby={privacyId}
        checked={checked}
        disabled={problem === 'unsupported'}
        onChange={onChoose}
      />
      <span className="block h-full rounded-lg border border-border-subtle p-3 outline-1 -outline-offset-1 outline-transparent peer-checked:border-foreground peer-checked:outline-foreground peer-focus-visible:ring-[3px] peer-focus-visible:ring-ring/50">
        <span className="mb-2 flex items-center gap-2 text-sm font-medium">
          <Icon aria-hidden className="size-4 shrink-0" strokeWidth={1.75} />
          <span className="min-w-0 truncate">{engineName(engine, t)}</span>
          <RadioDot className="ml-auto" />
        </span>
        <span className="grid grid-cols-[1rem_minmax(4.5rem,max-content)_minmax(0,1fr)] gap-x-2">
          <Fact icon={Lock} name={t('interpretation.settings.privacy')}>
            <span id={privacyId}>
              <EnginePrivacy engine={engine} />
            </span>
          </Fact>
          <Fact icon={Wifi} name={t('interpretation.settings.network')}>
            {t(engine.offline ? 'interpretation.settings.works_offline' : 'interpretation.settings.needs_connection')}
          </Fact>
          <Fact icon={Languages} name={t('interpretation.settings.languages')}>
            {listLanguages(engineLanguages(engine))}
          </Fact>
          {usesTranslator && (
            <Fact icon={MessageSquareText} name={t('interpretation.settings.model_translation')}>
              {translator?.model} {/* A button in a label does not choose the engine. */}
              <button
                type="button"
                className="cursor-pointer underline underline-offset-2"
                onClick={() => openSettingsTab(TRANSLATION_MODEL_SETTINGS.path)}>
                {t(translator ? 'interpretation.settings.change_model' : TRANSLATION_MODEL_SETTINGS.label)}
              </button>
            </Fact>
          )}
          {engine.pricingUrl && (
            <Fact icon={Coins} name={t('interpretation.settings.cost')}>
              {t(costKey)}{' '}
              <a
                href={engine.pricingUrl}
                target="_blank"
                rel="noreferrer"
                className="whitespace-nowrap underline underline-offset-2">
                {t('interpretation.settings.prices')}
              </a>
            </Fact>
          )}
        </span>
        {problem && (
          <span className="mt-1 flex items-center gap-2 text-xs leading-6">
            {problem === 'model_installing' ? (
              <LoaderCircle aria-hidden className="size-3.5 shrink-0 text-muted-foreground motion-safe:animate-spin" />
            ) : (
              <TriangleAlert aria-hidden className="size-3.5 shrink-0 text-warning" />
            )}
            {problemText(problem)}
          </span>
        )}
      </span>
    </label>
  )
}

interface SetupProps {
  readonly services: ReturnType<typeof engineOffer>['services']
}

/** Stands in for the engines in the cloud until one of them has a key. */
function CloudSetup({ services }: SetupProps) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-col rounded-lg border border-dashed border-border p-3">
      <h3 className="mb-2 flex items-center gap-2 text-sm font-medium">
        <Cloud aria-hidden className="size-4 shrink-0" strokeWidth={1.75} />
        {t('interpretation.settings.cloud_setup')}
      </h3>
      <p className="mb-3 text-xs leading-6 text-muted-foreground">{t('interpretation.settings.cloud_setup_hint')}</p>
      <div className="mt-auto flex flex-wrap gap-2">
        {services.map(({ providerId, service }) => (
          <SettingsButton key={providerId} place={providerSettings(providerId)} service={service} />
        ))}
      </div>
    </div>
  )
}

function EnginePrivacy({ engine }: { readonly engine: InterpretationEngineInfo }) {
  const { t } = useTranslation()
  if (engine.demo) return t('interpretation.settings.demo_privacy')
  if (engine.kind === 'local') return t('interpretation.caption.audio.local')
  return engine.status === 'needs-translation-model'
    ? t('interpretation.settings.privacy_no_translator', { service: engine.service })
    : receiversText(engine, t)
}

interface FactProps {
  readonly icon: typeof Lock
  readonly name: string
  readonly children: ReactNode
}

function Fact({ icon: Icon, name, children }: FactProps) {
  return (
    <span className="col-span-full grid grid-cols-subgrid items-start text-xs leading-6">
      <Icon aria-hidden className="mt-1.5 size-3.5 text-muted-foreground" strokeWidth={1.75} />
      <span className="text-muted-foreground">{name}</span>
      <span>{children}</span>
    </span>
  )
}
