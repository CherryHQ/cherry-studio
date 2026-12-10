import type { LanguageModelMiddleware } from 'ai'

import { compatibleGeminiContent, geminiSignatures, omitGeminiSignature } from '@main/ai/messages/geminiTextSignature'

export const geminiCompatibleToolSignatures: LanguageModelMiddleware = {
  specificationVersion: 'v3',
  transformParams: async ({ params }) => {
    // A tool-continuation recovery (#26937) resends the full history without any thought signature.
    const omitAll = params.providerOptions?.cherry?.omitReplayOpaqueState === true
    return {
      ...params,
      prompt: params.prompt.map((message) => {
        if (message.role !== 'assistant') return message
        let hasSignedCall = false
        let batchEnd = 0
        let omitBatch = false
        return {
          ...message,
          content: message.content.map((part, index) => {
            if (part.type !== 'tool-call' || part.providerExecuted) return part
            if (index >= batchEnd) {
              omitBatch = false
              for (batchEnd = index; batchEnd < message.content.length; batchEnd++) {
                const call = message.content[batchEnd]
                if (call.type !== 'tool-call' || call.providerExecuted) break
                omitBatch ||= call.providerOptions?.cherry?.omitGeminiThoughtSignature === true
              }
            }
            if (omitAll || omitBatch) return omitGeminiSignature(part)
            const options = part.providerOptions
            const recorded = geminiSignatures(options)[0]?.[1]
            const { extraContent, google } = compatibleGeminiContent(options)
            const nested =
              typeof google.thought_signature === 'string' && google.thought_signature.trim()
                ? google.thought_signature
                : undefined
            if (!recorded && !nested && hasSignedCall) return part
            hasSignedCall ||= Boolean(recorded || nested)
            return {
              ...part,
              providerOptions: {
                ...options,
                ...(recorded && { google: { ...options?.google, thoughtSignature: recorded } }),
                openaiCompatible: {
                  ...options?.openaiCompatible,
                  extra_content: {
                    ...extraContent,
                    google: { ...google, thought_signature: nested ?? recorded ?? 'skip_thought_signature_validator' }
                  }
                }
              }
            }
          })
        }
      })
    }
  }
}
