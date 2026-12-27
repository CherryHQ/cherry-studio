import type { MessageCountTokensParams, MessageCreateParams } from '@anthropic-ai/sdk/resources'

import { loggerService } from '@logger'
import {
  ALL_MEDIA,
  resolveMediaCapabilities,
  resolveToolResultMediaCapabilities
} from '@main/ai/messages/messageCapabilities'
import { toModelMessages } from '@main/ai/messages/messageRules'
import { resolveAiSdkProviderId, resolveEffectiveEndpoint, resolveRuntimeProviderId } from '@main/ai/provider/endpoint'
import { resolveNativeFileSupport } from '@main/ai/runtime/aiSdk'
import { resolveModelTokenDialect, type TokenDialect } from '@main/ai/tokens/dialect'
import { countToolDefs, estimateModelMessagesFootprint } from '@main/ai/tokens/footprint'
import { getTextTokenizer } from '@main/ai/tokens/profiles'
import { tokenxTokenizer } from '@main/ai/tokens/textTokenizer'
import { ENDPOINT_TYPE } from '@shared/data/types/model'

import { MessageConverterFactory } from '../adapters'
import { type ResolvedGatewayModelAddress, resolveGatewayModelAddress } from '../utils/models'
import { boundedBodyTokens } from './fallbackEstimate'
import { tryRemoteAnthropicCount } from './remoteAnthropicCount'
import { toWireToolDefs } from './wireToolDefs'

const logger = loggerService.withContext('GatewayTokenEstimate')

/**
 * Estimate `input_tokens` for `POST /v1/messages/count_tokens` against the representation
 * the downstream provider actually receives.
 *
 * - **anthropic dialect** → the provider's own `count_tokens` (authoritative), with the
 *   local estimate as fallback when the endpoint/credentials are unavailable.
 * - **everything else** → local: run the same Anthropic→`ModelMessage[]` conversion the
 *   real `/messages` request uses, then tokenize it (openai via `gpt-tokenizer`, others via
 *   `tokenx`; images via the per-dialect pixel formula). This is why capability-stripped
 *   images and tool definitions are counted correctly — unlike the old raw-body walk.
 *
 * Never throws: on model-resolve failure it degrades to the Anthropic dialect with
 * all-media capabilities, and if the loosely-validated body defeats the converter it
 * degrades further to a bounded raw-body estimate — count_tokens must not 500 a client.
 */
export async function estimateAnthropicRequestTokens(
  body: MessageCreateParams,
  signal?: AbortSignal,
  internal = false
): Promise<number> {
  try {
    return await estimateConvertedRequest(body, signal, internal)
  } catch (error) {
    // Block elements are only loosely validated (`z.unknown()`, `tools` untyped), so
    // conversion can throw on malformed blocks — degrade instead of surfacing a 500.
    logger.warn('conversion-based estimate failed, using bounded raw-body estimate', error as Error)
    return boundedBodyTokens(body, tokenxTokenizer)
  }
}

async function estimateConvertedRequest(
  body: MessageCreateParams,
  signal: AbortSignal | undefined,
  internal: boolean
): Promise<number> {
  let dialect: TokenDialect = 'anthropic'
  let caps = ALL_MEDIA
  let resolved: ResolvedGatewayModelAddress | undefined
  let supportsPdfDocuments: boolean | undefined
  try {
    resolved = await resolveGatewayModelAddress(body.model, internal)
    dialect = resolveModelTokenDialect(resolved.provider, resolved.model)
    caps = resolveMediaCapabilities(resolved.model)
    const endpoint = resolveEffectiveEndpoint(
      resolved.provider,
      resolved.model,
      internal ? ENDPOINT_TYPE.ANTHROPIC_MESSAGES : undefined
    )
    const adapter = resolveAiSdkProviderId(resolved.provider, endpoint.endpointType)
    const runtimeProviderId = resolveRuntimeProviderId(resolved.provider, resolved.model, endpoint.endpointType)
    supportsPdfDocuments = resolveNativeFileSupport(resolved.provider, resolved.model, {
      endpointType: endpoint.endpointType,
      aiSdkProviderId: adapter,
      runtimeProviderId
    }).pdf
  } catch (error) {
    logger.warn('model resolve failed, using anthropic/all-media fallback', error as Error)
  }

  const converter = MessageConverterFactory.create(
    'anthropic',
    supportsPdfDocuments !== undefined ? { supportsPdfDocuments } : undefined
  )
  const uiMessages = converter.toUIMessages(body)
  const tools = converter.toAiSdkTools?.(body)
  const wireTools = await toWireToolDefs(tools)

  // Anthropic: prefer the provider's authoritative count; fall through to local on failure.
  // Skip remote counting when PDFs are downgraded to omission text so the estimate matches generation.
  // The remote request is the wire-converted one: historical `tool_use.name`s are rewritten
  // with the converter's mapping so they match the normalized definitions — else the endpoint
  // could reject the mismatch, or count an oversize raw name generation never transmits.
  if (
    dialect === 'anthropic' &&
    resolved &&
    !(supportsPdfDocuments === false && hasNonTextDocumentBlock(body.messages))
  ) {
    const rename = converter.toProviderToolName?.bind(converter)
    const remote = await tryRemoteAnthropicCount(
      {
        messages: rename ? renameToolUses(body.messages, rename) : body.messages,
        ...(body.system !== undefined ? { system: body.system } : {}),
        ...(wireTools !== undefined ? { tools: wireTools as MessageCountTokensParams['tools'] } : {})
      },
      resolved.provider,
      resolved.model,
      resolved.apiModelId,
      signal
    )
    if (remote !== undefined) return remote
  }

  const toolResultCaps = resolveToolResultMediaCapabilities(caps, dialect)
  const modelMessages = await toModelMessages(uiMessages, caps, tools, toolResultCaps)
  const tokenizer = await getTextTokenizer(dialect)
  const messageTokens = await estimateModelMessagesFootprint(modelMessages, { dialect, tokenizer }, signal)
  return messageTokens + countToolDefs(wireTools, tokenizer)
}

function isNonTextDocumentBlock(block: unknown): boolean {
  if (!block || typeof block !== 'object') return false
  const record = block as { type?: unknown; source?: { type?: unknown } | null }
  return record.type === 'document' && record.source?.type !== 'text'
}

function hasNonTextDocumentBlock(messages: MessageCreateParams['messages']): boolean {
  if (!Array.isArray(messages)) return false
  return messages.some((msg) => {
    if (!Array.isArray(msg?.content)) return false
    return msg.content.some((block) => {
      if (isNonTextDocumentBlock(block)) return true
      if (!block || typeof block !== 'object') return false
      const toolResult = block as { type?: unknown; content?: unknown }
      return (
        toolResult.type === 'tool_result' &&
        Array.isArray(toolResult.content) &&
        toolResult.content.some(isNonTextDocumentBlock)
      )
    })
  })
}

/** Rewrite historical `tool_use.name`s to the same wire-safe names the tool definitions use. */
function renameToolUses(
  messages: MessageCreateParams['messages'],
  rename: (toolName: string) => string
): MessageCreateParams['messages'] {
  return messages.map((msg) => {
    if (!Array.isArray(msg.content)) return msg
    let changed = false
    const content = msg.content.map((block) => {
      if (block.type !== 'tool_use' || typeof block.name !== 'string') return block
      const name = rename(block.name)
      if (name === block.name) return block
      changed = true
      return { ...block, name }
    })
    return changed ? { ...msg, content } : msg
  })
}
