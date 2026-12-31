import { AsyncLocalStorage } from 'node:async_hooks'

import { type ChatBudgetAttempt, createChatBodyRetryController } from '@cherrystudio/model-runtime/retry'
import { definePlugin } from '@cherrystudio/model-runtime/runtime'

const chatBodyAttempt = new AsyncLocalStorage<ChatBudgetAttempt>()

const controller = createChatBodyRetryController({
  getStore: () => chatBodyAttempt.getStore(),
  run: (attempt, fn) => Promise.resolve(chatBodyAttempt.run(attempt, fn))
})

export const applyChatBodyRetry = controller.applyChatBodyRetry
export const chatBodyRetry = controller.chatBodyRetry

export const observeChatBodyPlugin = definePlugin({
  name: 'observe-chat-body',
  configureContext: (context) => {
    context.middlewares ??= []
    context.middlewares.push(controller.createObserveChatBodyMiddleware())
  }
})
