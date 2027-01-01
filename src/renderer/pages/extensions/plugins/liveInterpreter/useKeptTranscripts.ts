import type { TFunction } from 'i18next'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import { loggerService } from '@logger'
import { formatDuration } from '@renderer/components/interpretation/formatDuration'
import ConfirmActionPopup from '@renderer/components/popups/ConfirmActionPopup'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import type { InterpretationTranscript, InterpretationTranscriptHead } from '@shared/ai/interpretation'
import { pairOf } from '@shared/utils/interpretationSetup'

import { usePairName } from './LanguagePairPicker'

const logger = loggerService.withContext('LiveInterpreterTranscript')
const LIST = 'ai.interpretation.transcript.list'

/** Every kept transcript, latest first. Absent until they are known. */
export function useKeptTranscripts() {
  const { data: items, error, mutate } = useSWR(LIST, () => ipcApi.request(LIST))
  useIpcOn('ai.interpretation.transcript.changed', () => void mutate())
  return { items, failed: error !== undefined }
}

/**
 * The text stays out of any cache, because it has to be gone once it is deleted. It is read again when the list has a
 * new head: the last gap of a session can arrive after its end.
 */
export function useKeptTranscript(head: InterpretationTranscriptHead) {
  const [read, setRead] = useState<{ transcript?: InterpretationTranscript; failed?: boolean }>({})
  useEffect(() => {
    let current = true
    ipcApi.request('ai.interpretation.transcript.read', { sessionId: head.sessionId }).then(
      (transcript) => current && setRead({ transcript }),
      (error: unknown) => {
        logger.warn('Failed to read a kept transcript', error as Error)
        if (current) setRead({ failed: true })
      }
    )
    return () => void (current = false)
  }, [head])
  return read
}

/** How a kept transcript is called, and what else the list says about it. */
export function useTranscriptLabels() {
  const { t, i18n } = useTranslation()
  const pairName = usePairName()
  return {
    titleOf: ({ startedAt }: Pick<InterpretationTranscriptHead, 'startedAt'>) =>
      new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium', timeStyle: 'short' }).format(startedAt),
    detailsOf: ({ durationMs, directions }: InterpretationTranscriptHead) => [
      formatDuration(durationMs),
      pairName(pairOf(directions))
    ],
    sentences: (count: number) => t('interpretation.settings.transcript.sentences', { count })
  }
}

/** Asks first. True once the text is gone. */
export function askToDelete(t: TFunction, title: string, action: () => Promise<void>): Promise<boolean> {
  return ConfirmActionPopup.show({
    title,
    content: t('interpretation.settings.transcript.delete_description'),
    okText: t('common.delete'),
    danger: true,
    action
  })
}
