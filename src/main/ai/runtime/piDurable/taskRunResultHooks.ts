import type { Context } from '@earendil-works/chord/context'
import type { GenerationHooks, HookApi } from '@earendil-works/pi-durable'

import { parseTaskRunResult, TASK_RUN_RESULT_CORRECTION } from '@main/ai/agents/taskRunResult'

/**
 * Durable has no structured final answer, so a task run checks its answer
 * here: an answer that is not a valid result is asked for once more, and the
 * second answer stands whatever it is.
 */
export const taskRunResultHooks: Pick<GenerationHooks, 'onYield'> = {
  async onYield(answer, api, context) {
    const texts = answer.content.flatMap((block) => (block.type === 'text' ? [block.text] : []))
    if (parseTaskRunResult(texts.at(-1) ?? '') || (await alreadyCorrected(api, context))) return undefined
    return { kind: 'continue', continue: TASK_RUN_RESULT_CORRECTION }
  }
}

/** A continuation starts a new generation, so the latest user message tells whether this run was already asked. */
async function alreadyCorrected(api: HookApi, context: Context): Promise<boolean> {
  let cursor: Parameters<HookApi['entries']>[2]
  do {
    const page = await api.entries({}, 20, cursor, context)
    for (const entry of page.items) {
      const user = entry.model?.findLast((message) => message.role === 'user')
      if (user) return userText(user.content) === TASK_RUN_RESULT_CORRECTION
    }
    cursor = page.next
  } while (cursor !== undefined)
  return false
}

function userText(content: string | readonly { type: string; text?: string }[]): string {
  return typeof content === 'string' ? content : content.map((block) => block.text ?? '').join('')
}
