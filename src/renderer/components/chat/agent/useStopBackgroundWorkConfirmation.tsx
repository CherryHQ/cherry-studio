import type { TFunction } from 'i18next'
import { useCallback } from 'react'
import { useTranslation } from 'react-i18next'

import ConfirmActionPopup from '@renderer/components/popups/ConfirmActionPopup'
import { useAgentSessionBackgroundTasks } from '@renderer/hooks/agent/useAgentSessionBackgroundTasks'
import { ipcApi } from '@renderer/ipc'
import type { AgentSessionEditTarget } from '@shared/ai/agentSessionEdit'
import { aiErrorCodes } from '@shared/ipc/errors/ai'
import { IpcError } from '@shared/ipc/errors/IpcError'

/**
 * Asks to stop a session's running background tasks before an edited message is saved, in the same
 * dialog as the edit's own warning. `confirmEdit` resolves the edit target to save, whose version
 * includes the stopped tasks, at once when none run, or undefined when the user cancels.
 */
export function useStopBackgroundWorkConfirmation(sessionId: string | undefined) {
  const { t } = useTranslation()
  const tasks = useAgentSessionBackgroundTasks(sessionId)
  const confirmEdit = useCallback(
    async <T extends AgentSessionEditTarget>(target: T): Promise<T | undefined> => {
      if (!sessionId || tasks.length === 0) return target
      let saved = target
      const confirmed = await ConfirmActionPopup.show({
        title: t('agent.edit_resend.save'),
        content: (
          <>
            <p className="mb-2">{t('agent.edit_resend.warning')}</p>
            <p>{t('agent.edit_resend.background_tasks')}</p>
            <ul className="mt-1 list-disc! pl-5">
              {tasks.map((task) => (
                <li key={task.id}>{task.description}</li>
              ))}
            </ul>
          </>
        ),
        okText: t('agent.edit_resend.save'),
        cancelText: t('common.cancel'),
        danger: true,
        action: async () => {
          try {
            const { version } = await ipcApi.request('ai.agent.session.edit_stop_background_work', {
              sessionId,
              target: { messageId: target.messageId, version: target.version }
            })
            saved = { ...target, version }
          } catch (error) {
            throw stopFailure(error, t)
          }
        }
      })
      return confirmed ? saved : undefined
    },
    [sessionId, t, tasks]
  )
  return { tasks, confirmEdit }
}

function stopFailure(error: unknown, t: TFunction): unknown {
  if (!(error instanceof IpcError) || error.code !== aiErrorCodes.AI_AGENT_SESSION_EDIT_FAILED) return error
  const reason = (error.data as { reason?: unknown } | undefined)?.reason
  if (reason === 'busy') return new Error(t('agent.edit_resend.error.busy'))
  if (reason === 'close_failed') return new Error(t('agent.edit_resend.error.close_failed'))
  if (reason === 'history_changed') return new Error(t('agent.edit_resend.error.history_changed'))
  return error
}
