import { useState } from 'react'

import { useSharedCacheValue } from '@data/hooks/useCache'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import type { InterpretationTranscriptResult } from '@shared/ai/interpretation'

const logger = loggerService.withContext('InterpretationTranscript')

type Problem = NonNullable<InterpretationTranscriptResult['problem']>

/** What happens to the text of a session. Every one except `kept` loses it with the next start. */
export const KEEPING_TEXTS = {
  kept: 'interpretation.transcript.kept',
  'not-kept': 'interpretation.transcript.not_kept',
  'disk-full': 'interpretation.transcript.problem_disk_full',
  'no-access': 'interpretation.transcript.problem_no_access',
  unknown: 'interpretation.transcript.problem_unknown'
} as const satisfies Record<'kept' | 'not-kept' | Problem, string>

/** Whether transcripts are kept on this computer, and whether that of this session is. */
export function useTranscriptKeeping(sessionId?: string) {
  const [keep, saveKeep] = usePreference('feature.interpretation.transcript.keep')
  const result = useSharedCacheValue('interpretation.transcript.result')
  const [retrying, setRetrying] = useState(false)
  const own = result?.sessionId === sessionId ? result : undefined

  return {
    on: keep === 'on',
    /** Absent for the moment before the main process has stored it. `ask` until someone has answered. */
    status: own && !own.problem ? 'kept' : keep === 'on' ? own?.problem : keep === 'ask' ? 'ask' : 'not-kept',
    /** At most an earlier save is on the disk then, whether or not someone has changed their mind since. */
    saveFailed: own?.problem !== undefined,
    retrying,
    choose: (on: boolean) =>
      void saveKeep(on ? 'on' : 'off').catch((error: unknown) =>
        logger.error('Failed to save whether transcripts are kept', error as Error)
      ),
    retry: async () => {
      setRetrying(true)
      try {
        await ipcApi.request('ai.interpretation.transcript.retry')
      } catch (error) {
        logger.error('Failed to keep the transcript again', error as Error)
      } finally {
        setRetrying(false)
      }
    }
  } as const
}

export type TranscriptKeeping = ReturnType<typeof useTranscriptKeeping>
