import { isToolUIPart, type UIMessage } from 'ai'

import {
  type AssistantPart,
  compatibleGeminiContent,
  geminiSignatures,
  hasGeminiSignature,
  hasSignedGeminiWhitespace,
  isSignedGeminiWhitespace,
  omitGeminiSignature,
  omitSignedGeminiWhitespace
} from '@cherrystudio/model-runtime/wire'
import { UniqueModelIdSchema } from '@shared/data/types/model'

export {
  compatibleGeminiContent,
  geminiSignatures,
  hasGeminiSignature,
  hasSignedGeminiWhitespace,
  isSignedGeminiWhitespace,
  omitGeminiSignature,
  omitSignedGeminiWhitespace
}

export function legacyGeminiHistory(messages: UIMessage[], targetModelId: string): (part: AssistantPart) => boolean {
  const foreign = new Map<string, boolean>()
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    const metadata = message.metadata
    const source = UniqueModelIdSchema.safeParse(
      metadata && typeof metadata === 'object' && 'modelId' in metadata ? metadata.modelId : undefined
    )
    const isForeign = source.success && source.data !== targetModelId
    for (const part of message.parts) {
      if (isToolUIPart(part)) {
        const key = `tool:${part.toolCallId}`
        // Reused call IDs cannot identify a unique source.
        foreign.set(key, isForeign && !foreign.has(key))
      } else if (part.type === 'text') {
        for (const [, signature] of geminiSignatures(part.providerMetadata)) {
          const key = `text:${signature}`
          foreign.set(key, isForeign && foreign.get(key) !== false)
        }
      }
    }
  }
  return (part) => {
    if (part.type === 'text') {
      return geminiSignatures(part.providerOptions).some(([, signature]) => foreign.get(`text:${signature}`))
    }
    return part.type === 'tool-call' && foreign.get(`tool:${part.toolCallId}`) === true
  }
}
