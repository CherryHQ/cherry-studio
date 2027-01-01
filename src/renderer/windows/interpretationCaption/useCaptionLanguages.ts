import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import type { InterpretationDirection } from '@shared/ai/interpretation'

import { type LanguagePair, pairOf } from './languagePair'

const logger = loggerService.withContext('InterpretationCaption')

export interface CaptionLanguages {
  /** What the session's engine can interpret. Empty until the main process has answered. */
  readonly supported: readonly InterpretationDirection[]
  readonly pair: LanguagePair
  /** The pair in words. */
  readonly label: string
  readonly nameOf: (language: string) => string
}

export function useCaptionLanguages(engineId: string, current: readonly InterpretationDirection[]): CaptionLanguages {
  const { i18n } = useTranslation()
  const [supported, setSupported] = useState<readonly InterpretationDirection[]>([])

  useEffect(() => {
    let cancelled = false
    ipcApi
      .request('ai.interpretation.engine.list')
      .then((engines) => {
        if (!cancelled) setSupported(engines.find(({ id }) => id === engineId)?.languages ?? [])
      })
      .catch((error: unknown) => logger.error('Failed to read the languages of the engine', error as Error))
    return () => {
      cancelled = true
    }
  }, [engineId])

  return useMemo(() => {
    const names = new Intl.DisplayNames([i18n.language], { type: 'language', languageDisplay: 'standard' })
    const nameOf = (language: string) => names.of(language) ?? language
    const pair = pairOf(current)
    return {
      supported,
      pair,
      label: `${nameOf(pair.source)} ${pair.bothWays ? '⇄' : '→'} ${nameOf(pair.target)}`,
      nameOf
    }
  }, [supported, current, i18n.language])
}
