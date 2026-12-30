import i18n from '@renderer/i18n/resolver'
import { ipcApi } from '@renderer/ipc'
import { popup } from '@renderer/services/popup'
import { isAgentAssistantMissingError } from '@shared/ipc/errors/ai'

/**
 * Run `action`, which needs Cherry Assistant. When none is active, offer to add it back and,
 * once confirmed, run the same `action` again. Declining changes nothing and resolves normally.
 */
export async function runWithCherryAssistant(action: () => Promise<void>): Promise<void> {
  try {
    return await action()
  } catch (error) {
    if (!isAgentAssistantMissingError(error)) throw error
  }

  const confirmed = await popup.confirm({
    icon: null,
    title: i18n.t('agent.builtin.cherry_assistant.add_back.title'),
    content: i18n.t('agent.builtin.cherry_assistant.add_back.description'),
    okText: i18n.t('agent.builtin.cherry_assistant.add_back.confirm'),
    cancelText: i18n.t('common.cancel'),
    centered: true
  })
  if (!confirmed) return

  // The action opens its own session, so the Assistant needs no empty one.
  await ipcApi.request('ai.agent.assistant.add_back', { createSession: false })
  await action()
}
