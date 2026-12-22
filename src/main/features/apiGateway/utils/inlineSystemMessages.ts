import { CLAUDE_CODE_RUNTIME_CONTEXT_PREFIX } from '@main/ai/steerReminder'
import type { AppProviderId } from '@main/ai/types'
import type { CherryUIMessage } from '@shared/data/types/message'
import { ENDPOINT_TYPE, type EndpointType } from '@shared/data/types/model'

/**
 * Verified against the installed SDKs:
 * - `@ai-sdk/anthropic` 3.0.103 pushes `{ role: 'system' }` and adds the
 *   `mid-conversation-system-2026-04-07` beta itself (`dist/index.mjs:2380`)
 * - `@ai-sdk/openai` 3.0.53 pushes it on the responses path (`:2761`)
 *
 * Deliberately excluded: `@ai-sdk/google` throws `system messages are only supported at
 * the beginning of the conversation` (`:523`), and the `*-text-completions` /
 * `ollama-generate` converters throw `Unexpected system message in prompt`.
 *
 * The two chat endpoints an arbitrary server can sit behind are excluded for the same
 * reason: serializing the shape is not accepting it. `openai-chat-completions` reaches
 * every OpenAI-compatible backend (litellm, vLLM, sglang), and a chat template that
 * requires `system` at `messages[0]` answers `System message must be at the beginning`
 * with a 400; Ollama chat hands the messages to a per-model renderer that may instead
 * drop a later system message silently. The gateway resolves one endpoint type for all
 * of them and has no per-backend capability signal, so neither can stay in place.
 *
 * For non-Claude-Code requests targeting `openai-chat-completions` without the beta
 * header, `positionInlineSystemMessages` downgrades non-leading `system` messages in
 * place to `role: 'user'` rather than hoisting them into `messages[0]`, keeping strict
 * templates happy without invalidating the leading KV cache prefix.
 */
const SYSTEM_IN_PLACE_ENDPOINTS: ReadonlySet<EndpointType> = new Set([
  ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
  ENDPOINT_TYPE.OPENAI_RESPONSES
])

/** Whether `endpointType` keeps a non-leading system message in place instead of rejecting it. */
export function keepsSystemMessagesInPlace(endpointType: EndpointType | undefined, adapter?: AppProviderId): boolean {
  // The Open Responses serializer puts all system text in top-level instructions.
  return adapter !== 'open-responses' && endpointType !== undefined && SYSTEM_IN_PLACE_ENDPOINTS.has(endpointType)
}

const systemText = (message: CherryUIMessage): string =>
  message.parts
    .flatMap((part) => (part.type === 'text' ? [part.text] : []))
    .filter(Boolean)
    .join('\n\n')

/** Whether any `role: 'system'` message sits after the conversation has started. */
export function hasNonLeadingSystemMessage(messages: CherryUIMessage[]): boolean {
  const firstNonSystem = messages.findIndex((message) => message.role !== 'system')
  return firstNonSystem !== -1 && messages.slice(firstNonSystem).some((message) => message.role === 'system')
}

/**
 * Merge every `role: 'system'` message into one leading message, preserving order.
 * Returns the input unchanged when at most a leading system message is present.
 */
export function hoistSystemMessages(messages: CherryUIMessage[]): CherryUIMessage[] {
  if (!hasNonLeadingSystemMessage(messages)) return messages

  const system = messages.filter((message) => message.role === 'system')
  const rest = messages.filter((message) => message.role !== 'system')
  const text = system.map(systemText).filter(Boolean).join('\n\n')
  if (!text) return rest

  return [{ ...system[0], role: 'system', parts: [{ type: 'text', text }] }, ...rest]
}

function downgradeNonLeadingSystemMessages(messages: CherryUIMessage[]): CherryUIMessage[] {
  const firstNonSystem = messages.findIndex((message) => message.role !== 'system')
  if (firstNonSystem === -1) return messages

  const result: CherryUIMessage[] = messages.slice(0, firstNonSystem)
  for (let index = firstNonSystem; index < messages.length; index++) {
    const message = messages[index]
    if (message.role !== 'system') {
      result.push(message)
      continue
    }
    const textParts = message.parts.filter((part) => part.type === 'text' && part.text.trim().length > 0)
    if (textParts.length === 0) continue
    result.push({ ...message, role: 'user', parts: textParts })
  }
  return result
}

/** The beta a client sets to declare it can send — and downgrade from — inline system messages. */
export const MID_CONVERSATION_SYSTEM_BETA = 'mid-conversation-system-2026-04-07'

function negotiatedMidConversationSystem(requestHeaders: Headers | undefined): boolean {
  const betas = requestHeaders?.get('anthropic-beta')
  return (
    betas !== null && betas !== undefined && betas.split(',').some((b) => b.trim() === MID_CONVERSATION_SYSTEM_BETA)
  )
}

/**
 * The Agent SDK retries without the beta when a 400's message names it, then sticky-disables
 * it for the session. Its matcher reads the message text, so the beta name and the literal
 * `anthropic-beta` must both survive into the error envelope verbatim.
 */
function midConversationSystemUnsupported(): Error & { status: number } {
  const error = new Error(
    `Unexpected role "system" in input message role list: ` +
      `anthropic-beta ${MID_CONVERSATION_SYSTEM_BETA} is not supported for this target model.`
  ) as Error & { status: number }
  error.status = 400
  return error
}

/**
 * Place inline system messages for the resolved target.
 *
 * @throws a 400 naming the beta when the client negotiated it, so it downgrades itself.
 */
export function positionInlineSystemMessages(
  messages: CherryUIMessage[],
  endpointType: EndpointType | undefined,
  requestHeaders: Headers | undefined,
  isClaudeCodeAgentRequest = false,
  adapter?: AppProviderId
): CherryUIMessage[] {
  const claudeCodeAdapter = isClaudeCodeAgentRequest ? adapter : undefined
  if (keepsSystemMessagesInPlace(endpointType, claudeCodeAdapter)) return messages
  if (!hasNonLeadingSystemMessage(messages)) return messages
  if (negotiatedMidConversationSystem(requestHeaders)) throw midConversationSystemUnsupported()
  if (isClaudeCodeAgentRequest) {
    let hasAssistant = false
    messages = messages.map((message) => {
      hasAssistant ||= message.role === 'assistant'
      const { parts } = message
      if (!hasAssistant || message.role !== 'system' || !parts.length || !parts.every((part) => part.type === 'text')) {
        return message
      }
      return {
        ...message,
        role: 'user',
        parts: parts.map((part, index) =>
          index === 0 ? { ...part, text: CLAUDE_CODE_RUNTIME_CONTEXT_PREFIX + part.text } : part
        )
      }
    })
  } else if (endpointType === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS) {
    return downgradeNonLeadingSystemMessages(messages)
  }
  // Keep the adapter's existing serialization of the initialization instruction blocks.
  if (claudeCodeAdapter === 'open-responses') return messages
  return hoistSystemMessages(messages)
}
