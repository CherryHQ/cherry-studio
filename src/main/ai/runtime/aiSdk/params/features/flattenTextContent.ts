import { createFlattenTextContentMiddleware } from '@cherrystudio/model-runtime/middlewares'
import { definePlugin } from '@cherrystudio/model-runtime/runtime'
import { ENDPOINT_TYPE } from '@shared/data/types/model'

import type { RequestFeature } from '../feature'

export { createFlattenTextContentMiddleware }

const createFlattenTextContentPlugin = () =>
  definePlugin({
    name: 'flatten-text-content',
    enforce: 'pre',

    configureContext: (context) => {
      context.middlewares = context.middlewares || []
      context.middlewares.push(createFlattenTextContentMiddleware())
    }
  })

export const flattenTextContentFeature: RequestFeature = {
  name: 'flatten-text-content',
  // Trusted-caller (apiGateway relay) requests own their payload shape: #25910 pins
  // Claude Code runtime reminders reaching the upstream as separate text parts, so
  // the relay's chat-completions requests are never flattened.
  applies: (scope) =>
    scope.endpointType === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS && scope.request.contextOwner !== 'caller',
  contributeModelAdapters: () => [createFlattenTextContentPlugin()]
}
