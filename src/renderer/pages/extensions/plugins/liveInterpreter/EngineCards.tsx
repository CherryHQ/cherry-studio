import { ArrowUpRight, Cloud, Languages, Laptop, LoaderCircle, Lock, TriangleAlert, Wifi } from 'lucide-react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { engineName } from '@renderer/components/interpretation/engineName'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
import type { InterpretationEngineInfo, InterpretationModelChoice } from '@shared/ai/interpretation'

import { EngineModels } from './EngineModels'
import { engineLanguages, engineProblem } from './interpreterSetup'
import { useLanguageList } from './LanguagePairPicker'
import { useProblemText } from './problemText'
import { RadioDot } from './RadioDot'
import { SettingPanel } from './Setting'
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
          {engines.map((info) => (
            <EngineCard
              key={info.id}
              engine={info}
              models={modelsOf(info.id)}
              checked={info.id === engine?.id}
              onChoose={() => chooseEngine(info.id)}
            />
          ))}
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
  return (
    <label className="group relative min-w-0 cursor-pointer has-disabled:cursor-not-allowed has-disabled:opacity-60">
      <input
        type="radio"
        name="interpreter-engine"
        className="peer sr-only"
        aria-label={engineName(engine, t)}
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
            <EnginePrivacy engine={engine} />
          </Fact>
          <Fact icon={Wifi} name={t('interpretation.settings.network')}>
            {t(engine.offline ? 'interpretation.settings.works_offline' : 'interpretation.settings.needs_connection')}
          </Fact>
          <Fact icon={Languages} name={t('interpretation.settings.languages')}>
            {listLanguages(engineLanguages(engine))}
          </Fact>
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

function EnginePrivacy({ engine }: { readonly engine: InterpretationEngineInfo }) {
  const { t } = useTranslation()
  if (engine.demo) return t('interpretation.settings.demo_privacy')
  return engine.kind === 'cloud'
    ? t('interpretation.caption.audio.cloud', { service: engine.service })
    : t('interpretation.caption.audio.local')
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
