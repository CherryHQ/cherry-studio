import { ENDPOINT_TYPE, type EndpointType, type ReasoningFormatType } from '@cherrystudio/provider-registry'

import type { TokenDialect } from '../types/aiSdk'

/** Wire dialect derived directly from `@cherrystudio/provider-registry`'s `ReasoningFormatType`. */
export type WireDialect = Exclude<ReasoningFormatType, 'none'>

/** Maps canonical `EndpointType` to its wire dialect without duplicating protocol enums. */
export function resolveEndpointWireDialect(endpointType: EndpointType | undefined): WireDialect {
  switch (endpointType) {
    case ENDPOINT_TYPE.ANTHROPIC_MESSAGES:
      return 'anthropic'
    case ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT:
      return 'gemini'
    case ENDPOINT_TYPE.OPENAI_RESPONSES:
      return 'openai-responses'
    case ENDPOINT_TYPE.OLLAMA_CHAT:
    case ENDPOINT_TYPE.OLLAMA_GENERATE:
      return 'ollama'
    default:
      return 'openai-chat'
  }
}

/** Maps canonical `EndpointType` to the four-family token & media wire dialect. */
export function resolveEndpointTokenDialect(endpointType: EndpointType | undefined): TokenDialect {
  switch (endpointType) {
    case ENDPOINT_TYPE.ANTHROPIC_MESSAGES:
      return 'anthropic'
    case ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT:
      return 'google'
    case ENDPOINT_TYPE.OLLAMA_CHAT:
    case ENDPOINT_TYPE.OLLAMA_GENERATE:
      return 'ollama'
    default:
      return 'openai'
  }
}
