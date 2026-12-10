import {
  createCustomParamsFetch as createPortableCustomParamsFetch,
  selectCustomBodyParameters
} from '@cherrystudio/model-runtime/runtime'

import { applyChatTokenFieldRetry } from '../retry/chatTokenFieldRetry'

export { selectCustomBodyParameters }

export function createCustomParamsFetch(
  innerFetch: typeof globalThis.fetch,
  customParams: Record<string, unknown>,
  chatCompletions = false
): typeof globalThis.fetch {
  return createPortableCustomParamsFetch(
    innerFetch,
    customParams,
    chatCompletions ? { chatCompletions: true, onChatBody: applyChatTokenFieldRetry } : false
  )
}
