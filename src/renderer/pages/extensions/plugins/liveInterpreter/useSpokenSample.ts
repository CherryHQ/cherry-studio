import { useEffect, useRef, useState } from 'react'

import { refusalReason } from '@renderer/components/interpretation/captionErrors'
import { useCaptionSession } from '@renderer/components/interpretation/captionSession'
import { SpokenPlayer } from '@renderer/components/interpretation/spoken/SpokenPlayer'
import { appLanguageOptions } from '@renderer/i18n/languages'
import i18n from '@renderer/i18n/resolver'
import { ipcApi } from '@renderer/ipc'
import { voiceLocale } from '@shared/utils/interpretationVoices'

import { isActive } from './useInterpreterSetup'

const primary = (tag: string) => new Intl.Locale(tag).language

/** A sentence in the language itself. Where the app has no texts in it, its name has to do. */
async function sampleText(language: string): Promise<string> {
  const locale = voiceLocale(language)
  const catalogs = appLanguageOptions.map(({ value }) => value)
  const catalog = catalogs.find((tag) => tag === locale) ?? catalogs.find((tag) => primary(tag) === primary(locale))
  if (!catalog) return new Intl.DisplayNames([language], { type: 'language' }).of(language) ?? language
  await i18n.loadLanguages(catalog)
  return i18n.getFixedT(catalog)('interpretation.settings.spoken.sample_text')
}

/** Plays a sentence with the saved voice and speed, as long as no session listens. */
export function useSpokenSample(output: string | null | undefined, volume: number) {
  const state = useCaptionSession()?.state
  const listening = Boolean(state && isActive(state) && state.phase !== 'paused')
  const [player] = useState(() => new SpokenPlayer())
  const [language, setLanguage] = useState<string>()
  const [problem, setProblem] = useState<'busy' | 'failed'>()
  const latest = useRef(0)

  useEffect(() => player.setVolume(volume / 100), [player, volume])

  // A sample belongs to its device, and a session would interpret it.
  useEffect(() => {
    return () => {
      latest.current += 1
      player.stop()
      setLanguage(undefined)
    }
  }, [player, output, listening])

  const stop = () => {
    latest.current += 1
    player.stop()
    setLanguage(undefined)
  }

  const play = async (next: string) => {
    stop()
    const turn = latest.current
    const isCurrent = () => turn === latest.current
    setProblem(undefined)
    if (!output) return
    setLanguage(next)
    try {
      const input = { language: next, text: await sampleText(next) }
      const sample = await ipcApi.request('ai.interpretation.spoken.sample', input)
      if (!isCurrent()) return
      if ('problem' in sample) setProblem('failed')
      else await player.play(sample.audio, output)
    } catch (error) {
      if (isCurrent()) setProblem(refusalReason(error) === 'busy' ? 'busy' : 'failed')
    } finally {
      if (isCurrent()) setLanguage(undefined)
    }
  }

  return { /** The language whose sample is being made or played. */ language, problem, play, stop }
}
