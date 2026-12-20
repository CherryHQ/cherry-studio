import { defineExtension, defineTool, GenerationTask, hook } from '@earendil-works/pi-durable'
import { obj } from '@earendil-works/pi-schema'
import { expect, it } from 'vitest'

import { openDurableHarness } from './behaviorHarness'

it('recovers from a provider context overflow after a parallel tool batch', async () => {
  const h = await openDurableHarness(
    () => {},
    [
      defineExtension({
        name: 'pages',
        tools: [
          defineTool({
            name: 'page',
            description: 'Read a page',
            parameters: obj({}),
            replay: 'safe',
            execute: async () => ({ output: [{ type: 'text', text: 'page data '.repeat(200) }] })
          })
        ]
      })
    ],
    {
      settings: {
        retry: { enabled: false },
        compaction: { enabled: true, reserveTokens: 16384, keepRecentTokens: 1000 }
      }
    }
  )
  const thread = await h.harness.createThread()
  h.harness.script(thread, [
    { text: 'Earlier answer' },
    { text: '', toolCalls: Array.from({ length: 20 }, () => ({ name: 'page', args: {} })) },
    {
      error:
        "400: This model's maximum context length is 1048576 tokens. Please reduce the length of the messages or completion."
    },
    { text: 'Earlier work and tool results' },
    { text: 'Recovered answer' }
  ])
  await h.harness.sendUser(thread, 'Earlier request')
  await h.harness.settle()
  await h.harness.sendUser(thread, 'Read all pages')
  await h.harness.settle()
  const facts = await h.harness.withCall(thread, (ports) => ports.ledger.read(thread))
  expect(h.errors).toEqual([])
  expect(facts.history.some((entry) => entry.kind === 'compaction')).toBe(true)
  expect(facts.history.some((entry) => entry.kind === 'assistant' && entry.text === 'Recovered answer')).toBe(true)
})

it.each(['recover', 'still too long', 'no history'])(
  'handles a normalized gateway overflow once: %s',
  async (scenario) => {
    const requests: string[] = []
    const observe = defineExtension({
      name: 'observe',
      hooks: [
        hook(GenerationTask, {
          async beforeRequest(request) {
            requests.push(JSON.stringify(request.messages))
            return undefined
          }
        })
      ]
    })
    const h = await openDurableHarness(() => {}, [observe], {
      settings: { retry: { enabled: false }, compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 16384 } }
    })
    const thread = await h.harness.createThread()
    const overflow = {
      error:
        'cherry-gateway API error (400): {"error":{"message":"Input is too long.","code":"context_length_exceeded","provider_code":"validation_error"}}'
    }
    const history = scenario !== 'no history'
    if (history) {
      h.harness.script(thread, [{ text: 'Previous response' }])
      await h.harness.sendUser(thread, 'old content '.repeat(1000))
      await h.harness.settle()
      requests.length = 0
    }
    h.harness.script(thread, [
      overflow,
      { text: 'Summary of old content' },
      scenario === 'recover' ? { text: 'Recovered' } : overflow,
      { text: 'Unexpected retry' }
    ])
    await h.harness.sendUser(thread, 'Continue work')
    await h.harness.settle()
    const facts = await h.harness.withCall(thread, (ports) => ports.ledger.read(thread))
    expect(requests).toHaveLength(history ? 2 : 1)
    expect(facts.history.filter((entry) => entry.kind === 'compaction')).toHaveLength(history ? 1 : 0)
    if (history) {
      expect(requests[1]).toContain('Continue work')
      expect(requests[1]).toContain('Summary of old content')
      expect(requests[1]).not.toContain('old content old content')
    }
    expect(facts.history.some((entry) => entry.kind === 'assistant' && entry.text === 'Recovered')).toBe(
      scenario === 'recover'
    )
  }
)
