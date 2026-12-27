import { useEffect, useEffectEvent, useMemo, useState } from 'react'

import { loggerService } from '@logger'
import { projectedReplies, type TopicView } from '@renderer/utils/message/projectedReplies'
import { type ActiveExecution, classifyTurn, type TopicStreamStatus } from '@shared/ai/transport'
import type { CherryUIMessage } from '@shared/data/types/message'

import type { ReplyHistory } from './useHistoryRowUpdates'

const logger = loggerService.withContext('useHistoryReplies')
// A failed read may retain a streamed reply until a later history update replaces that row.
type Handoff = { outcome: 'written' | 'not-found' } | { outcome: 'unconfirmed'; before?: WeakRef<object> }

function historyOwns(
  row: Extract<ReturnType<ReplyHistory['lookup']>, { kind: 'row' }>['row'],
  handoff?: Handoff
): boolean {
  return (
    row.status !== 'pending' &&
    (handoff?.outcome === 'written' || (handoff?.outcome === 'unconfirmed' && row !== handoff.before?.deref()))
  )
}

export function useHistoryReplies(
  view: TopicView | null,
  expected: readonly ActiveExecution[],
  history: ReplyHistory,
  status: TopicStreamStatus | undefined
): CherryUIMessage[] {
  const [handoff, setHandoff] = useState<{ topicId: string; attempts: Map<number, Handoff> }>()
  const replies = useMemo(() => projectedReplies(view, expected), [view, expected])
  const topicId = view?.topicId
  const turn = classifyTurn(status)
  const ready =
    !turn.isAwaitingApproval &&
    (turn.isTerminal || (turn.isStreamLive && replies.some(({ execution }) => execution.status === 'active')))
  const saved =
    (ready || history.membershipChange) && history.layout
      ? replies.flatMap(({ execution }) =>
          execution.savedMessageId ? [{ attemptId: execution.attemptId, id: execution.savedMessageId }] : []
        )
      : []
  const key = JSON.stringify(saved)
  const adopt = useEffectEvent((current: () => boolean) => {
    if (!topicId) return
    for (const { attemptId, id } of saved) {
      const member = history.lookup(id)
      const result = handoff?.topicId === topicId ? handoff.attempts.get(attemptId) : undefined
      if (member.kind === 'excluded' || result?.outcome === 'not-found') continue
      if (member.kind === 'row' && historyOwns(member.row, result)) continue
      // While handoff is paused, only confirm whether an unlocated persisted reply was removed.
      if (!ready && member.kind !== 'unknown') continue
      const record = (outcome: Handoff) => {
        if (!current() || (!ready && outcome.outcome !== 'not-found')) return
        setHandoff((previous) => {
          const attempts = new Map(
            saved.flatMap(({ attemptId: active }) => {
              const result = previous?.topicId === topicId && previous.attempts.get(active)
              return result ? [[active, result] as const] : []
            })
          )
          attempts.set(attemptId, outcome)
          return { topicId, attempts }
        })
      }
      const unconfirmed: Handoff = {
        outcome: 'unconfirmed',
        before: member.kind === 'row' ? new WeakRef(member.row) : undefined
      }
      void history.refreshRow(id).then(
        (outcome) => record(outcome === 'pending' ? unconfirmed : { outcome }),
        (error) => {
          logger.warn('Could not read committed reply', { topicId, id, error })
          record(unconfirmed)
        }
      )
    }
  })
  // A new page can contain a stale placeholder. A membership change can leave the pages unchanged.
  useEffect(() => {
    let current = true
    adopt(() => current)
    return () => {
      current = false
    }
  }, [topicId, key, history.layout, history.membershipChange, ready])

  return useMemo(
    () =>
      replies.flatMap(({ execution, message }) => {
        const id = execution.savedMessageId
        const result = handoff?.topicId === topicId ? handoff?.attempts.get(execution.attemptId) : undefined
        if (id && result?.outcome === 'not-found') return []
        if (id && history.layout && (result || ready)) {
          const member = history.lookup(id)
          if (member.kind === 'excluded' || (member.kind === 'unknown' && result?.outcome === 'written')) return []
          if (member.kind === 'row' && historyOwns(member.row, result)) return []
        }
        return [message]
      }),
    [replies, topicId, history, handoff, ready]
  )
}
