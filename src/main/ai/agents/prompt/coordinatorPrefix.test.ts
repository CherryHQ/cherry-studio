import { readFileSync } from 'node:fs'

import {
  type AssistantMessage,
  type Context,
  type Message,
  type Model,
  normalizeContext,
  type ObjectTransports
} from '@earendil-works/pi-ai'
import { stream } from '@earendil-works/pi-ai/api/anthropic-messages'
import { expect, it } from 'vitest'

import { buildCoordinatorReminder } from './coordinatorPrompt'

type AnthropicRequest = Parameters<NonNullable<ObjectTransports['anthropic-messages']>>[0]

const { instructions } = JSON.parse(readFileSync('resources/builtin-agents/personal-assistant/agent.json', 'utf8')) as {
  instructions: string
}

const model: Model<'anthropic-messages'> = {
  id: 'claude-sonnet-4-5',
  name: 'Claude Sonnet',
  api: 'anthropic-messages',
  provider: 'anthropic',
  baseUrl: 'https://api.anthropic.com',
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: false,
  contextWindow: 200_000,
  maxTokens: 4096
}

async function capture(context: Context): Promise<AnthropicRequest> {
  let captured: AnthropicRequest | undefined
  const result = await stream(model, normalizeContext(context), {
    apiKey: 'request-capture',
    cacheRetention: 'none',
    objectTransports: {
      'anthropic-messages': async (body) => {
        captured = body
        throw new Error('Request captured before remote execution')
      }
    }
  }).result()
  if (!captured) throw new Error(result.errorMessage ?? 'Pi did not serialize the request')
  return captured
}

function text(content: string) {
  return { type: 'text', text: content } as const
}

function answer(content: string, timestamp: number): AssistantMessage {
  return {
    role: 'assistant',
    content: [text(content)],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { ...model.cost, total: 0 }
    },
    stopReason: 'stop',
    timestamp
  }
}

it('serializes equivalent instructions, tool order, and committed messages across coordinator updates', async () => {
  const tools = [
    { name: 'tool_search', description: 'Search available tools', parameters: { type: 'object', properties: {} } },
    { name: 'reply', description: 'Reply to the assigning coordinator', parameters: { type: 'object', properties: {} } }
  ]
  const committed: Message[] = [
    { role: 'user', content: 'Prepare the report.', timestamp: 1 },
    {
      ...answer('', 2),
      content: [{ type: 'toolCall', id: 'toolu_check', name: 'tool_search', arguments: {} }],
      stopReason: 'toolUse'
    },
    {
      role: 'toolResult',
      toolCallId: 'toolu_check',
      toolName: 'tool_search',
      content: [text('Checks are available.')],
      isError: false,
      timestamp: 3
    },
    answer('The report is in progress.', 4)
  ]
  const nextInput = 'Wait for the checks before sharing it.'
  const reminder = buildCoordinatorReminder([{ kind: 'result', deliveryId: 'r4', inputId: 'm9', status: 'completed' }])
  const followup: Message = { role: 'user', content: [text(nextInput), text(reminder)], timestamp: 5 }
  const nextReply = answer('The checks finished.', 6)
  const options = { systemPrompt: instructions, tools }

  const first = await capture({ ...options, messages: committed })
  const withReminder = await capture({ ...options, messages: [...committed, followup] })
  const afterReply = await capture({
    ...options,
    messages: [...committed, followup, nextReply, { role: 'user', content: 'Show the result.', timestamp: 7 }]
  })
  const reordered = await capture({ ...options, tools: [...tools].reverse(), messages: committed })

  expect(first.system).toContainEqual(expect.objectContaining(text(instructions)))
  expect(withReminder.messages.at(-1)).toEqual({ role: 'user', content: [text(nextInput), text(reminder)] })
  expect(reminder).toContain('r4')
  expect(JSON.stringify(withReminder.system)).toBe(JSON.stringify(first.system))
  expect(JSON.stringify(afterReply.system)).toBe(JSON.stringify(first.system))
  expect(JSON.stringify(withReminder.tools)).toBe(JSON.stringify(first.tools))
  expect(JSON.stringify(afterReply.tools)).toBe(JSON.stringify(first.tools))
  expect(JSON.stringify(withReminder.messages.slice(0, first.messages.length))).toBe(JSON.stringify(first.messages))
  expect(JSON.stringify(afterReply.messages.slice(0, withReminder.messages.length))).toBe(
    JSON.stringify(withReminder.messages)
  )
  expect(JSON.stringify(reordered.tools)).not.toBe(JSON.stringify(first.tools))
})
