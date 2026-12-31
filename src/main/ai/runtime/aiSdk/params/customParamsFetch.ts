import {
  createCustomParamsFetch as createPortableCustomParamsFetch,
  selectCustomBodyParameters
} from '@cherrystudio/model-runtime/runtime'
import { t } from '@main/i18n'
import type { EndpointType } from '@shared/data/types/model'

import { applyChatBodyRetry } from '../retry/chatBodyRetry'

export { selectCustomBodyParameters }

export function createCustomParamsFetch(
  innerFetch: typeof globalThis.fetch,
  customParams: Record<string, unknown>,
  chatCompletions = false,
  endpointType?: EndpointType
): typeof globalThis.fetch {
  return createPortableCustomParamsFetch(innerFetch, customParams, {
    chatCompletions,
    endpointType,
    ...(chatCompletions ? { onChatBody: applyChatBodyRetry } : {}),
    adaptiveThinkingBudgetErrorMessage: t('error.adaptive_thinking_budget')
  })
}
