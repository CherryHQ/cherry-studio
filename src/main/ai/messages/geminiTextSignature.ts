import type { JSONObject, JSONValue, LanguageModelV3Message, SharedV3ProviderOptions } from '@ai-sdk/provider'
import { isToolUIPart, type ModelMessage, type UIMessage } from 'ai'

import type { AssistantPart } from '@main/ai/replay/types'
import { UniqueModelIdSchema } from '@shared/data/types/model'

export function geminiSignatures(options: SharedV3ProviderOptions | undefined): Array<[string, string]> {
  const signatures: Array<[string, string]> = []
  for (const [namespace, optionsValue] of Object.entries(options ?? {})) {
    const signature = optionsValue?.thoughtSignature
    if (typeof signature === 'string' && signature.trim()) signatures.push([namespace, signature])
  }
  return signatures
}

export function isSignedGeminiWhitespace(text: string, options: SharedV3ProviderOptions | undefined): boolean {
  return text.length > 0 && !text.trim() && geminiSignatures(options).length > 0
}

export function hasSignedGeminiWhitespace(messages: UIMessage[] | undefined): boolean {
  return (
    messages?.some(
      (message) =>
        message.role === 'assistant' &&
        message.parts.some((part) => part.type === 'text' && isSignedGeminiWhitespace(part.text, part.providerMetadata))
    ) === true
  )
}

export function omitSignedGeminiWhitespace<T extends ModelMessage | LanguageModelV3Message>(messages: T[]): T[] {
  return messages.map((message) => {
    if (message.role !== 'assistant' || typeof message.content === 'string') return message
    const content = message.content.filter(
      (part) => part.type !== 'text' || !isSignedGeminiWhitespace(part.text, part.providerOptions)
    )
    if (content.length === message.content.length) return message
    return { ...message, content: content.length ? content : [{ type: 'text', text: '...' }] }
  })
}

function asObject(value: JSONValue | undefined): JSONObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

export function compatibleGeminiContent(options: SharedV3ProviderOptions | undefined) {
  const extraContent = asObject(options?.openaiCompatible?.extra_content)
  return { extraContent, google: asObject(extraContent.google) }
}

export function hasGeminiThought(options: SharedV3ProviderOptions | undefined): boolean {
  return Object.values(options ?? {}).some((value) => value?.thought === true)
}

export function hasGeminiSignature(options: SharedV3ProviderOptions | undefined): boolean {
  const compatible = compatibleGeminiContent(options).google.thought_signature
  return geminiSignatures(options).length > 0 || (typeof compatible === 'string' && compatible.trim().length > 0)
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
      } else if (part.type === 'text' || part.type === 'file') {
        for (const [, signature] of geminiSignatures(part.providerMetadata)) {
          const key = `${part.type}:${signature}`
          foreign.set(key, isForeign && foreign.get(key) !== false)
        }
      }
    }
  }
  return (part) => {
    if (part.type === 'text' || part.type === 'file') {
      return geminiSignatures(part.providerOptions).some(([, signature]) => foreign.get(`${part.type}:${signature}`))
    }
    return part.type === 'tool-call' && foreign.get(`tool:${part.toolCallId}`) === true
  }
}

export function omitGeminiSignature(part: Exclude<AssistantPart, { type: 'reasoning' }>) {
  if (part.type === 'tool-call' && part.providerExecuted) return part
  const providerOptions = { ...part.providerOptions }
  for (const [key] of geminiSignatures(part.providerOptions)) {
    const options = { ...providerOptions[key] }
    delete options.thoughtSignature
    providerOptions[key] = options
  }
  if (part.type === 'file') {
    for (const [key, value] of Object.entries(providerOptions)) {
      if (value?.thought !== true) continue
      const options = { ...value }
      delete options.thought
      providerOptions[key] = options
    }
  }
  const { extraContent, google } = compatibleGeminiContent(providerOptions)
  if ('thought_signature' in google) {
    const remaining = { ...google }
    delete remaining.thought_signature
    const extra = { ...extraContent }
    if (Object.keys(remaining).length) extra.google = remaining
    else delete extra.google
    const compatible = { ...providerOptions.openaiCompatible }
    if (Object.keys(extra).length) compatible.extra_content = extra
    else delete compatible.extra_content
    providerOptions.openaiCompatible = compatible
  }
  if (part.type === 'tool-call') {
    providerOptions.cherry = { ...providerOptions.cherry, omitGeminiThoughtSignature: true }
  }
  return { ...part, providerOptions }
}
