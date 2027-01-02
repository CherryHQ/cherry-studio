import { useTranslation } from 'react-i18next'

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { DefaultModelSelector } from '@renderer/components/DefaultModelSelector'
import { providerSettings, TRANSLATION_MODEL_SETTINGS } from '@renderer/components/interpretation/captionErrors'
import { engineName } from '@renderer/components/interpretation/engineName'
import { receiversText } from '@renderer/components/interpretation/receivers'
import { useModels } from '@renderer/hooks/useModel'
import { useProviders } from '@renderer/hooks/useProvider'
import type { InterpretationEngineInfo } from '@shared/ai/interpretation'
import type { Model } from '@shared/data/types/model'
import { canTranslateInterpretation } from '@shared/utils/interpretationSetup'

import { EngineModels } from './EngineModels'
import { Setting } from './Setting'
import { SettingsButton } from './SettingsButton'
import type { InterpreterSetup } from './useInterpreterSetup'

const logger = loggerService.withContext('LiveInterpreterSettings')

export function EngineSettings({
  setup: { engines, engine, modelsOf, chooseEngine }
}: {
  readonly setup: InterpreterSetup
}) {
  const { t } = useTranslation()
  const { providers } = useProviders()
  if (!engines) return null
  const label = t('interpretation.settings.engine')
  const engineLabel = (info: InterpretationEngineInfo) => {
    if (info.kind === 'local') return t('interpretation.settings.on_this_computer')
    const provider = providers.find(({ id }) => id === info.providerId)
    return [engineName(info, t), provider?.name ?? info.providerId].filter(Boolean).join(' · ')
  }

  return (
    <div className="space-y-2">
      {engines.length ? (
        <Setting label={label}>
          <Select value={engine?.id ?? ''} onValueChange={chooseEngine}>
            <SelectTrigger size="sm" aria-label={label}>
              <SelectValue placeholder={t('interpretation.settings.engine_not_chosen')} />
            </SelectTrigger>
            <SelectContent>
              {engines.map((info) => (
                <SelectItem key={info.id} value={info.id}>
                  {engineLabel(info)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Setting>
      ) : (
        <p className="text-sm text-muted-foreground">{t('interpretation.settings.no_engine')}</p>
      )}
      {engine?.kind === 'local' && <EngineModels models={modelsOf(engine.id)} />}
      {engine?.kind === 'cloud' && <CloudModels engine={engine} />}
    </div>
  )
}

function CloudModels({ engine }: { readonly engine: Extract<InterpretationEngineInfo, { kind: 'cloud' }> }) {
  const { t } = useTranslation()
  const realtime = engine.realtimeModel
  const needsTranslator = realtime?.role === 'recognition'
  const receivers =
    needsTranslator && !engine.translator
      ? t('interpretation.settings.privacy_no_translator', { service: engine.service })
      : receiversText(engine, t)
  const pricingNote =
    realtime?.role === 'combined'
      ? t('interpretation.settings.cost_cloud')
      : needsTranslator
        ? t(
            engine.translator?.local
              ? 'interpretation.settings.cost_recognition'
              : 'interpretation.settings.cost_separate'
          )
        : undefined

  return (
    <>
      {realtime && (
        <Setting
          label={t(realtime.role === 'recognition' ? 'interpretation.settings.model_recognition' : 'common.model')}>
          <span className="max-w-full text-sm break-all">{realtime.id}</span>
        </Setting>
      )}
      {needsTranslator && <CloudTranslationModel />}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <div className="space-y-1 text-xs text-muted-foreground">
          <p>{receivers}</p>
          {engine.pricingUrl && (
            <p>
              {pricingNote && `${pricingNote} `}
              <a href={engine.pricingUrl} target="_blank" rel="noreferrer" className="underline underline-offset-2">
                {t('interpretation.settings.prices')}
              </a>
            </p>
          )}
        </div>
        {engine.providerId && <SettingsButton place={providerSettings(engine.providerId)} />}
      </div>
    </>
  )
}

function CloudTranslationModel() {
  const { t } = useTranslation()
  const { providers } = useProviders()
  const { models } = useModels()
  const [id, setModel] = usePreference('feature.translate.model_id')
  const model = models.find((candidate) => candidate.id === id)
  const canChoose = (candidate: Model) =>
    canTranslateInterpretation(
      candidate,
      providers.find((provider) => candidate.providerId === provider.id)
    )
  return (
    <Setting label={t('interpretation.settings.app_translation_model')}>
      {models.some(canChoose) ? (
        <DefaultModelSelector
          model={model && canChoose(model) ? model : undefined}
          providers={providers}
          filter={canChoose}
          forUtilityTask
          showSubscriptionOffers={false}
          onSelect={(next) => {
            if (next && canChoose(next)) {
              void setModel(next.id).catch((error: unknown) =>
                logger.error('Failed to save the translation model', error as Error)
              )
            }
          }}
          placeholder={t('settings.models.empty')}
        />
      ) : (
        <span className="text-sm text-muted-foreground">{t('common.none')}</span>
      )}
      <SettingsButton place={TRANSLATION_MODEL_SETTINGS} />
    </Setting>
  )
}
