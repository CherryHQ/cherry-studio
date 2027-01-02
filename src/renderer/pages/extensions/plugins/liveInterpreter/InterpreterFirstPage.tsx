import { useNavigate } from '@tanstack/react-router'
import { ChevronRight, Cloud, Laptop, Play, Square } from 'lucide-react'
import { useId } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, InfoTooltip } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { engineName } from '@renderer/components/interpretation/engineName'
import { receiverNames, receiversText } from '@renderer/components/interpretation/receivers'
import { useCaptionLook } from '@renderer/components/interpretation/useCaptionLook'
import { ShortcutKeycaps } from '@renderer/components/ShortcutKeycaps'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
import { isMac } from '@renderer/utils/platform'
import type { InterpretationEngineIdentity, InterpretationEngineInfo } from '@shared/ai/interpretation'
import { LIVE_INTERPRETER_PLUGIN_ID } from '@shared/ai/interpretation'
import { shareScript } from '@shared/ai/languageScripts'
import { directionsOf } from '@shared/utils/interpretationSetup'
import { formatShortcutDisplay } from '@shared/utils/shortcut'

import { ClickableIconTooltip } from '../ClickableIconTooltip'
import { CaptionPreview } from './CaptionPreview'
import { canInterpret } from './interpreterSetup'
import { LanguagePairPicker } from './LanguagePairPicker'
import { hasProblem, ProblemNotice } from './ProblemNotice'
import { Segments } from './Setting'
import {
  type InterpreterSession,
  type InterpreterSetup,
  useInterpreterSession,
  useInterpreterSetup
} from './useInterpreterSetup'

const PANEL = 'min-w-0 rounded-xl border border-border-subtle p-4'

/** How the captions look now, what is interpreted by whom, and the button that starts it. */
export function InterpreterFirstPage() {
  const setup = useInterpreterSetup()
  const session = useInterpreterSession(setup)
  const { look } = useCaptionLook()
  const receiverEngine = session.active
    ? session.active.engine
    : session.hasSnapshot && setup.enginesReady
      ? setup.engine
      : undefined

  return (
    <div className="space-y-3">
      <CaptionPreview look={look} pair={session.pair} engine={receiverEngine} />
      <div className="grid gap-3 @2xl/settings:grid-cols-[3fr_2fr]">
        <LanguagesPanel setup={setup} session={session} />
        <EnginePanel setup={setup} />
      </div>
      <StartBar setup={setup} session={session} receiverEngine={receiverEngine} />
    </div>
  )
}

interface PanelProps {
  readonly setup: InterpreterSetup
  readonly session: InterpreterSession
}

export function LanguagesPanel({ setup: { engine }, session: { pair, active, changePair } }: PanelProps) {
  const { t } = useTranslation()
  const titleId = useId()
  const bothWays = !engine || canInterpret(engine, directionsOf({ ...pair, twoWay: true }))
  // The session takes a change of direction only while it listens or is paused.
  const disabled = active && !['running', 'reconnecting', 'paused'].includes(active.phase)

  return (
    <section aria-labelledby={titleId} className={PANEL}>
      <div className="mb-3 flex min-h-8 flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <h2 id={titleId} className="text-sm font-medium">
          {t('interpretation.settings.languages')}
        </h2>
        <div className="flex items-center gap-1.5">
          {pair.twoWay && shareScript(pair.first, pair.second) && (
            <ClickableIconTooltip icon={InfoTooltip} content={t('interpretation.settings.same_script_hint')} />
          )}
          <Segments
            aria-label={t('interpretation.settings.direction')}
            disabled={disabled}
            value={pair.twoWay ? 'both' : 'one'}
            options={[
              { value: 'both', label: t('interpretation.settings.both_ways'), disabled: !bothWays },
              { value: 'one', label: t('interpretation.settings.one_way') }
            ]}
            onValueChange={(value) => void changePair({ ...pair, twoWay: value === 'both' })}
          />
        </div>
      </div>
      <LanguagePairPicker engine={engine} pair={pair} disabled={disabled} onChange={(next) => void changePair(next)} />
    </section>
  )
}

function EnginePanel({ setup: { engines, engine } }: { readonly setup: InterpreterSetup }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const titleId = useId()
  const nameId = useId()

  return (
    <section aria-labelledby={titleId} className={PANEL}>
      <h2 id={titleId} className="mb-3 flex min-h-8 items-center text-sm font-medium">
        {t('interpretation.settings.engine')}
      </h2>
      {engines?.length ? (
        <Button
          variant="outline"
          className="h-16 w-full justify-start gap-3 rounded-lg px-3 text-left font-normal"
          aria-labelledby={`${titleId} ${nameId}`}
          onClick={() =>
            void navigate({
              to: '/app/marketplace/plugins/$pluginId/$topicId',
              params: { pluginId: LIVE_INTERPRETER_PLUGIN_ID, topicId: 'recognition' }
            })
          }>
          {engine ? (
            <EngineSummary id={nameId} engine={engine} />
          ) : (
            <span id={nameId}>{t('interpretation.settings.engine_not_chosen')}</span>
          )}
          <ChevronRight aria-hidden className="ml-auto size-4 text-muted-foreground" />
        </Button>
      ) : (
        <p className="flex h-16 items-center rounded-lg border border-dashed border-border px-3 text-sm text-muted-foreground">
          {engines &&
            t(engines.length ? 'interpretation.settings.engine_not_chosen' : 'interpretation.settings.no_engine')}
        </p>
      )}
    </section>
  )
}

export function EngineSummary({ id, engine }: { readonly id?: string; readonly engine: InterpretationEngineInfo }) {
  const { t } = useTranslation()
  const Icon = engine.kind === 'cloud' ? Cloud : Laptop
  return (
    <>
      <Icon aria-hidden className="size-5 shrink-0 text-muted-foreground" strokeWidth={1.75} />
      <span id={id} className="min-w-0">
        <span className="block truncate text-sm leading-6 font-medium">{engineName(engine, t)}</span>
        <span className="block truncate text-xs leading-4 text-muted-foreground">
          {engine.kind === 'cloud' ? receiverNames(engine).join(' + ') : t('interpretation.settings.on_this_computer')}
        </span>
      </span>
    </>
  )
}

function StartBar({
  setup,
  session,
  receiverEngine
}: PanelProps & { readonly receiverEngine?: InterpretationEngineIdentity }) {
  const { t } = useTranslation()
  const { enginesFailed, refreshEngines, problem } = setup
  const { active, start, stop } = session

  return (
    <div className="flex min-h-11 flex-wrap items-center justify-between gap-x-6 gap-y-2">
      {!active && enginesFailed ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <p role="alert" className="text-sm text-muted-foreground">
            {t('interpretation.settings.engine_load_failed')}
          </p>
          <Button variant="outline" size="sm" onClick={refreshEngines}>
            {t('common.retry')}
          </Button>
        </div>
      ) : hasProblem({ setup, session, withFailure: true }) ? (
        <ProblemNotice setup={setup} session={session} withFailure />
      ) : (
        receiverEngine && (
          <p className="min-w-0 text-sm text-muted-foreground">
            {receiverEngine.kind === 'cloud'
              ? receiversText(receiverEngine, t)
              : t('interpretation.caption.audio.local')}
          </p>
        )
      )}
      <div className="ml-auto flex flex-wrap items-center justify-end gap-x-3 gap-y-2">
        <ToggleShortcut />
        {active ? (
          <Button
            variant="outline"
            className="min-w-28"
            disabled={active.phase === 'stopping'}
            onClick={() => void stop()}>
            <Square aria-hidden className="size-3.5 fill-current" />
            {t('interpretation.caption.action.stop')}
          </Button>
        ) : (
          <Button className="min-w-28" disabled={!receiverEngine || problem !== undefined} onClick={() => void start()}>
            <Play aria-hidden className="size-3.5 fill-current" />
            {t('interpretation.settings.start')}
          </Button>
        )}
      </div>
    </div>
  )
}

/** The keys that start and stop from any application, or the way to set them: no default is free everywhere. */
function ToggleShortcut() {
  const { t } = useTranslation()
  const [{ binding, enabled }] = usePreference('shortcut.interpretation.toggle')
  const label = t('settings.shortcuts.interpretation_toggle')
  if (enabled && binding.length > 0) {
    return (
      <span role="img" aria-label={`${label}: ${formatShortcutDisplay(binding, isMac)}`} className="flex gap-1">
        <ShortcutKeycaps binding={binding} />
      </span>
    )
  }
  return (
    <Button
      variant="ghost"
      size="sm"
      className="font-normal text-muted-foreground"
      aria-label={`${label}: ${t('settings.screenshot.shortcut.link')}`}
      onClick={() => openSettingsTab('/settings/shortcut?command=interpretation.toggle')}>
      {t('settings.screenshot.shortcut.link')}
    </Button>
  )
}
