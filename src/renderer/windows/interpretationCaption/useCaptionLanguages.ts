import { useEffect, useMemo, useState } from 'react'

import { loggerService } from '@logger'
import { useLanguageName } from '@renderer/components/interpretation/languageNames'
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
}

export function useCaptionLanguages(engineId: string, current: readonly InterpretationDirection[]): CaptionLanguages {
  const nameOf = useLanguageName()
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
    const pair = pairOf(current)
    return {
      supported,
      pair,
      label: `${nameOf(pair.source)} ${pair.bothWays ? '⇄' : '→'} ${nameOf(pair.target)}`
    }
  }, [supported, current, nameOf])
}
