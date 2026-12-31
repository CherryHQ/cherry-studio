import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import type { InterpretationDirection } from '@shared/ai/interpretation'

const logger = loggerService.withContext('InterpretationCaption')

export interface CaptionLanguageOption {
  readonly key: string
  readonly label: string
  readonly directions: readonly InterpretationDirection[]
}

const keyOf = (directions: readonly InterpretationDirection[]) =>
  directions
    .map(({ source, target }) => `${source}>${target}`)
    .sort()
    .join(' ')

/** What the session's engine can interpret, two-way combinations first. */
export function useCaptionLanguages(engineId: string, current: readonly InterpretationDirection[]) {
  const { i18n } = useTranslation()
  const [languages, setLanguages] = useState<readonly InterpretationDirection[]>([])

  useEffect(() => {
    let cancelled = false
    ipcApi
      .request('ai.interpretation.engine.list')
      .then((engines) => {
        if (!cancelled) setLanguages(engines.find(({ id }) => id === engineId)?.languages ?? [])
      })
      .catch((error: unknown) => logger.error('Failed to read the languages of the engine', error as Error))
    return () => {
      cancelled = true
    }
  }, [engineId])

  return useMemo(() => {
    const names = new Intl.DisplayNames([i18n.language], { type: 'language', languageDisplay: 'standard' })
    const nameOf = (tag: string) => names.of(tag) ?? tag
    const option = (directions: readonly InterpretationDirection[]): CaptionLanguageOption => {
      const [{ source, target }] = directions
      return {
        key: keyOf(directions),
        label: `${nameOf(source)} ${directions.length === 2 ? '⇄' : '→'} ${nameOf(target)}`,
        directions
      }
    }
    const twoWay = languages.flatMap((direction, index) => {
      const back = languages.findIndex(
        ({ source, target }) => source === direction.target && target === direction.source
      )
      return back > index ? [option([direction, languages[back]])] : []
    })
    return {
      options: [...twoWay, ...languages.map((direction) => option([direction]))],
      current: option(current)
    }
  }, [languages, current, i18n.language])
}
