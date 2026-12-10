import { AsyncLocalStorage } from 'node:async_hooks'

import { definePlugin } from '@cherrystudio/ai-core'
import { type ChatBudgetAttempt, createChatTokenFieldController } from '@cherrystudio/model-runtime/retry'

const chatBudgetAttempt = new AsyncLocalStorage<ChatBudgetAttempt>()

const controller = createChatTokenFieldController({
  getStore: () => chatBudgetAttempt.getStore(),
  run: async (attempt, fn) => await chatBudgetAttempt.run(attempt, fn)
})

export const applyChatTokenFieldRetry = controller.applyChatTokenFieldRetry
export const chatTokenFieldRetry = controller.chatTokenFieldRetry

export const observeChatBudgetPlugin = definePlugin({
  name: 'observe-chat-budget',
  configureContext: (context) => {
    context.middlewares ??= []
    context.middlewares.push(controller.createObserveChatBudgetMiddleware())
  }
})
