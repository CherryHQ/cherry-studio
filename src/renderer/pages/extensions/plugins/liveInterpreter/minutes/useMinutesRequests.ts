import { useTranslation } from 'react-i18next'

import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import type { MinutesOptions, MinutesPointEdit } from '@shared/ai/interpretationMinutes'

import { problemOf, refusalText } from './minutesProblems'
import type { ReceiverAnswer } from './useMinutes'

const logger = loggerService.withContext('LiveInterpreterMinutes')

/** Asks the main process and says why something was not done. Each action resolves to whether it was. */
export function useAgreedRequests(answer: ReceiverAnswer | undefined) {
  const { t } = useTranslation()
  const receiver = answer?.receiver

  const attempt = async (action: () => Promise<unknown>): Promise<boolean> => {
    try {
      await action()
      return true
    } catch (error) {
      const problem = problemOf(error)
      if (problem === 'failed') logger.error('A request about minutes failed', error as Error)
      if (problem === 'receiver_changed') answer?.refresh()
      toast.error(refusalText(t, problem))
      return false
    }
  }
  /** Only for a button or a question that names the service: it counts as consent. */
  const withConsent = async (action: (agreement: { receiverId: string; confirm?: true }) => Promise<unknown>) =>
    receiver !== undefined &&
    (await attempt(() => action({ receiverId: receiver.id, ...(!receiver.confirmed && { confirm: true }) })))

  return { attempt, withConsent }
}

/** What a person can do with the minutes of a session. */
export function useMinutesRequests(sessionId: string, answer: ReceiverAnswer | undefined) {
  const { attempt, withConsent } = useAgreedRequests(answer)
  return {
    start: (options: MinutesOptions, allowShort = false) =>
      withConsent((agreement) =>
        ipcApi.request('ai.interpretation.minutes.start', {
          ...agreement,
          sessionId,
          options,
          ...(allowShort && { allowShort })
        })
      ),
    retry: () => withConsent((agreement) => ipcApi.request('ai.interpretation.minutes.retry', agreement)),
    cancel: () => attempt(() => ipcApi.request('ai.interpretation.minutes.cancel')),
    edit: (writtenAt: number, pointId: string, edit: MinutesPointEdit) =>
      attempt(() => ipcApi.request('ai.interpretation.minutes.edit_point', { sessionId, writtenAt, pointId, edit })),
    restorePrevious: () => attempt(() => ipcApi.request('ai.interpretation.minutes.restore_previous', { sessionId }))
  }
}

export type MinutesRequests = ReturnType<typeof useMinutesRequests>
