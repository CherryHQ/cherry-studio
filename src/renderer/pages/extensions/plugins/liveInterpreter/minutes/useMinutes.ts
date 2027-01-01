import { useCallback, useEffect, useEffectEvent, useState } from 'react'

import { useDataChange } from '@data/hooks/useDataChange'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import type { KeptMinutes, MinutesReceiver, MinutesRunState } from '@shared/ai/interpretationMinutes'

import { type MinutesProblem, problemOf } from './minutesProblems'

const logger = loggerService.withContext('LiveInterpreterMinutes')

interface Answer<T> {
  readonly data?: T
  readonly problem?: MinutesProblem
}

/**
 * What the main process says, asked again with every change. Like transcripts it stays out of any cache, because it has
 * to be gone once it is deleted. Nothing is asked without a `key`, and an `answer` to an earlier one is `outdated`.
 */
function useAnswer<T>(key: string | undefined, ask: () => Promise<T>) {
  const [answer, setAnswer] = useState<Answer<T> & { readonly key: string }>()
  const [round, setRound] = useState(0)
  const request = useEffectEvent(ask)
  const refresh = useCallback(() => setRound((last) => last + 1), [])
  useIpcOn('ai.interpretation.minutes.changed', refresh)

  useEffect(() => {
    if (key === undefined) return
    let current = true
    request().then(
      (data) => current && setAnswer({ key, data }),
      (error: unknown) => {
        const problem = problemOf(error)
        if (problem === 'failed') logger.warn('Failed to ask about minutes', error as Error)
        if (current) setAnswer({ key, problem })
      }
    )
    return () => void (current = false)
  }, [key, round])

  return { answer, outdated: answer?.key !== key, refresh }
}

export type MinutesRun = Exclude<MinutesRunState, { phase: 'idle' }>

export interface SessionMinutesAnswer {
  /** The last run, if it was for this session. */
  readonly run?: MinutesRun
  /** Null for a session without minutes. Absent if they cannot be read. */
  readonly kept?: KeptMinutes | null
  readonly problem?: MinutesProblem
}

/** Undefined until it is known, and without a session. */
export function useSessionMinutes(sessionId: string | undefined): SessionMinutesAnswer | undefined {
  const { answer, outdated } = useAnswer(sessionId, async (): Promise<SessionMinutesAnswer> => {
    // Together, because a run that is done and its minutes belong to the same moment.
    const [run, kept] = await Promise.all([
      ipcApi.request('ai.interpretation.minutes.get_run'),
      ipcApi.request('ai.interpretation.minutes.read', { sessionId: sessionId! }).then(
        (minutes) => ({ kept: minutes }),
        (error: unknown) => ({ problem: problemOf(error) })
      )
    ])
    return { ...(run.phase !== 'idle' && run.sessionId === sessionId && { run }), ...kept }
  })
  if (!answer || outdated) return undefined
  return answer.data ?? { problem: answer.problem }
}

export interface ReceiverAnswer {
  readonly receiver?: MinutesReceiver
  readonly problem?: MinutesProblem
  readonly refresh: () => void
}

/** Who would get the text now, or what is missing. Undefined until it is known. */
export function useMinutesReceiver(): ReceiverAnswer | undefined {
  const [modelId] = usePreference('feature.interpretation.minutes.model_id')
  const [defaultModelId] = usePreference('chat.default_model_id')
  const [confirmed] = usePreference('feature.interpretation.minutes.confirmed_receivers')
  const key = JSON.stringify([modelId ?? defaultModelId, confirmed])
  const { answer, refresh } = useAnswer(key, () => ipcApi.request('ai.interpretation.minutes.get_receiver'))
  // Its name, its address or its switch may be different.
  useDataChange(['/providers', '/models'], refresh)
  return answer && { receiver: answer.data, problem: answer.problem, refresh }
}
