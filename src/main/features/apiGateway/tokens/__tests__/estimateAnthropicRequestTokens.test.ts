import type { MessageCreateParams } from '@anthropic-ai/sdk/resources'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { makeModel } from '@main/ai/__tests__/fixtures/model'
import { makeProvider } from '@main/ai/__tests__/fixtures/provider'
import { ENDPOINT_TYPE, MODEL_CAPABILITY } from '@shared/data/types/model'

const mocks = vi.hoisted(() => ({ resolveGatewayModelAddress: vi.fn(), tryRemoteAnthropicCount: vi.fn() }))

vi.mock('../../utils/models', () => ({ resolveGatewayModelAddress: mocks.resolveGatewayModelAddress }))
vi.mock('../remoteAnthropicCount', () => ({ tryRemoteAnthropicCount: mocks.tryRemoteAnthropicCount }))
vi.mock('@logger', () => ({
  loggerService: { withContext: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }
}))

import { estimateAnthropicRequestTokens } from '../estimateAnthropicRequestTokens'

/** Provider whose endpoint resolves to a given dialect. */
const anthropicProvider = () =>
  makeProvider({
    defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
    endpointConfigs: { [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { adapterFamily: 'anthropic' } }
  })

const openaiProvider = () =>
  makeProvider({
    defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
    endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { adapterFamily: 'openai-compatible' } }
  })

const aihubmixAnthropicProvider = () =>
  makeProvider({
    id: 'aihubmix',
    defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
    endpointConfigs: { [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { adapterFamily: 'aihubmix' } }
  })

const pdfBase64 = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n').toString('base64')
const pdfDocumentBlock = {
  type: 'document',
  title: 'report.pdf',
  source: { type: 'base64', media_type: 'application/pdf', data: pdfBase64 }
} as const
const textDocumentBlock = {
  type: 'document',
  title: 'notes.txt',
  source: { type: 'text', media_type: 'text/plain', data: 'Plain text document body.' }
} as const

const resolveTo = (model: ReturnType<typeof makeModel>, provider = anthropicProvider()) =>
  mocks.resolveGatewayModelAddress.mockReturnValue({
    providerId: 'p',
    apiModelId: 'm',
    uniqueModelId: 'p::m',
    provider,
    model
  })

const bigImage = 'A'.repeat(100_000)
const imageBlock = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: bigImage } } as const

const body = (messages: unknown, tools?: unknown) =>
  ({ model: 'p:m', messages, tools }) as unknown as MessageCreateParams

const visionModel = makeModel({ capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION] })
const textModel = makeModel({ capabilities: [] })

beforeEach(() => {
  vi.clearAllMocks()
  // Remote unavailable by default → every test exercises the local estimator.
  mocks.tryRemoteAnthropicCount.mockResolvedValue(undefined)
})

describe('estimateAnthropicRequestTokens', () => {
  it('resolves an internal Work token-count request through the agent route', async () => {
    resolveTo(textModel)

    await estimateAnthropicRequestTokens(body([{ role: 'user', content: 'hello' }]), undefined, true)

    expect(mocks.resolveGatewayModelAddress).toHaveBeenCalledWith('p:m', true)
  })

  it('#17079: a base64 image nested in tool_result costs its image constant, not its base64 length', async () => {
    resolveTo(textModel)
    const messages = [
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'shot', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: [imageBlock] }] }
    ]
    // The converter relocates the nested image into the carrying user message as a real
    // `file` part, so it is counted with the anthropic image constant (~1590) — neither the
    // ~16.7K tokenx-over-base64 of the old flattening nor the old heuristic's 750.
    const count = await estimateAnthropicRequestTokens(body(messages))
    expect(count).toBeGreaterThan(1000)
    expect(count).toBeLessThan(3000)
  })

  it('counts a surviving top-level vision image with the per-dialect constant, not its base64 length', async () => {
    resolveTo(visionModel)
    const count = await estimateAnthropicRequestTokens(body([{ role: 'user', content: [imageBlock] }]))
    // anthropic image constant (~1590) + framing — far below the ~100K base64 length.
    expect(count).toBeGreaterThan(1000)
    expect(count).toBeLessThan(3000)
  })

  // Image policy belongs to attachment routing (OCR text / a deliberate native fallback that
  // must reach the provider), so `stripUnsupportedMedia` gates only audio+video. A top-level
  // image therefore still rides the wire for a non-vision model — and the estimate follows the
  // wire rather than second-guessing it.
  it('counts a top-level image for a non-vision model too (image policy is not gated here)', async () => {
    resolveTo(textModel)
    const count = await estimateAnthropicRequestTokens(body([{ role: 'user', content: [imageBlock] }]))
    expect(count).toBeGreaterThan(1000)
    expect(count).toBeLessThan(3000)
  })

  it('adds tool-definition tokens from body.tools', async () => {
    resolveTo(textModel)
    const messages = [{ role: 'user', content: 'hi' }]
    const tools = [
      {
        name: 'search',
        description: 'search the web',
        input_schema: { type: 'object', properties: { q: { type: 'string', description: 'x'.repeat(500) } } }
      }
    ]
    const withTools = await estimateAnthropicRequestTokens(body(messages, tools))
    const without = await estimateAnthropicRequestTokens(body(messages))
    expect(withTools).toBeGreaterThan(without + 50)
  })

  it('degrades to a finite count (no throw) when the model cannot be resolved', async () => {
    mocks.resolveGatewayModelAddress.mockImplementation(() => {
      throw new Error('unknown model')
    })
    const count = await estimateAnthropicRequestTokens(body([{ role: 'user', content: 'hello world' }]))
    expect(Number.isFinite(count)).toBe(true)
    expect(count).toBeGreaterThan(0)
  })

  // Relocation works on every wire (that is why it replaced in-tool-result media): the image
  // leaves the tool output and rides the user message, so even an openai wire counts a real
  // image with its own constant (~765) rather than a note — and never the ~100K base64.
  it('openai wire: a relocated tool_result image costs the openai image constant, not its base64', async () => {
    resolveTo(visionModel, openaiProvider())
    const messages = [
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'shot', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: [imageBlock] }] }
    ]
    const tools = [{ name: 'shot', description: 'd', input_schema: { type: 'object' } }]
    const count = await estimateAnthropicRequestTokens(body(messages, tools))
    expect(count).toBeGreaterThan(500)
    expect(count).toBeLessThan(2000)
  })

  it('counts the normalized wire tool name, not an oversize raw name', async () => {
    resolveTo(textModel)
    const messages = [{ role: 'user', content: 'hi' }]
    // Invalid for the wire (spaces, 18K chars) — the converter renames it to a ≤64-char
    // sanitized+hashed name, and only that normalized definition reaches generation.
    const hugeName = 'bad name!'.repeat(2_000)
    const withHugeName = await estimateAnthropicRequestTokens(
      body(messages, [{ name: hugeName, description: 'd', input_schema: { type: 'object' } }])
    )
    const withShortName = await estimateAnthropicRequestTokens(
      body(messages, [{ name: 'short_name', description: 'd', input_schema: { type: 'object' } }])
    )
    expect(withHugeName).toBeLessThan(withShortName + 100)
  })

  it('remote count gets ONE conversion: historical tool_use names match the normalized def names', async () => {
    resolveTo(textModel) // anthropic dialect → the remote path runs first
    const hugeName = 'bad name!'.repeat(2_000)
    const messages = [
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: hugeName, input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] }
    ]
    await estimateAnthropicRequestTokens(
      body(messages, [{ name: hugeName, description: 'd', input_schema: { type: 'object' } }])
    )
    const request = mocks.tryRemoteAnthropicCount.mock.calls[0][0] as {
      messages: Array<{ content: Array<{ type: string; name?: string }> }>
      tools: Array<{ name: string }>
    }
    const defName = request.tools[0].name
    const useName = request.messages[0].content.find((block) => block.type === 'tool_use')?.name
    // A mismatch would make the endpoint reject the request, or count an oversize raw name
    // generation never transmits.
    expect(useName).toBe(defName)
    expect(defName.length).toBeLessThanOrEqual(64)
  })

  it('degrades to a raw-size heuristic (no 500) when blocks are malformed', async () => {
    resolveTo(textModel)
    // Loose block elements (`z.unknown()`) let null blocks through — conversion throws, the wrapper catches.
    const count = await estimateAnthropicRequestTokens(body([{ role: 'user', content: [null] }], [null]))
    expect(Number.isFinite(count)).toBe(true)
    expect(count).toBeGreaterThan(0)
  })

  it('prices a mixed-case data URL as media when malformed blocks trigger the raw-body fallback', async () => {
    resolveTo(textModel)
    const url = `DATA:IMAGE/PNG;BASE64,${'A'.repeat(100_000)}`
    const messages = [{ role: 'user', content: [null, { type: 'image', source: { type: 'url', url } }] }]
    const count = await estimateAnthropicRequestTokens(body(messages))
    expect(count).toBeLessThan(3000)
  })

  it('measures a mixed-case data URL image by its real dimensions instead of the fallback constant', async () => {
    resolveTo(visionModel)
    const png1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
    const url = `DATA:IMAGE/PNG;BASE64,${png1x1}`
    const messages = [{ role: 'user', content: [{ type: 'image', source: { type: 'url', url } }] }]
    const count = await estimateAnthropicRequestTokens(body(messages))
    expect(count).toBe(4)
  })

  it('skips remote count_tokens and counts omission text locally for PDF documents on Anthropic-dialect aggregators', async () => {
    resolveTo(makeModel({ apiModelId: 'claude-sonnet-4-5', capabilities: [] }), aihubmixAnthropicProvider())
    const messages = [
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'Read', input: {} }] },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu1', content: [pdfDocumentBlock] }]
      }
    ]
    const count = await estimateAnthropicRequestTokens(body(messages))
    expect(mocks.tryRemoteAnthropicCount).not.toHaveBeenCalled()
    expect(Number.isFinite(count)).toBe(true)
    expect(count).toBeGreaterThan(20)
  })

  it('skips remote count_tokens for top-level PDF document blocks on Anthropic-dialect aggregators', async () => {
    resolveTo(makeModel({ apiModelId: 'claude-sonnet-4-5', capabilities: [] }), aihubmixAnthropicProvider())
    const count = await estimateAnthropicRequestTokens(body([{ role: 'user', content: [pdfDocumentBlock] }]))
    expect(mocks.tryRemoteAnthropicCount).not.toHaveBeenCalled()
    expect(Number.isFinite(count)).toBe(true)
    expect(count).toBeGreaterThan(10)
  })

  it('skips remote count_tokens and includes context locally for text-source documents on Anthropic-dialect aggregators', async () => {
    resolveTo(makeModel({ apiModelId: 'claude-sonnet-4-5', capabilities: [] }), aihubmixAnthropicProvider())
    const withoutContext = await estimateAnthropicRequestTokens(body([{ role: 'user', content: [textDocumentBlock] }]))
    expect(mocks.tryRemoteAnthropicCount).not.toHaveBeenCalled()

    const withLongContext = await estimateAnthropicRequestTokens(
      body([
        {
          role: 'user',
          content: [{ ...textDocumentBlock, context: 'context detail '.repeat(40) }]
        }
      ])
    )
    expect(mocks.tryRemoteAnthropicCount).not.toHaveBeenCalled()
    expect(withLongContext).toBeGreaterThan(withoutContext + 40)
  })

  it('still uses remote count_tokens for text-source documents with context on first-party Anthropic', async () => {
    resolveTo(makeModel({ apiModelId: 'claude-sonnet-4-5', capabilities: [] }), anthropicProvider())
    mocks.tryRemoteAnthropicCount.mockResolvedValue(42)
    const count = await estimateAnthropicRequestTokens(
      body([{ role: 'user', content: [{ ...textDocumentBlock, context: 'Q4 context' }] }])
    )
    expect(mocks.tryRemoteAnthropicCount).toHaveBeenCalledTimes(1)
    expect(count).toBe(42)
  })

  it('still uses remote count_tokens for native PDF documents on first-party Anthropic', async () => {
    resolveTo(makeModel({ apiModelId: 'claude-sonnet-4-5', capabilities: [] }), anthropicProvider())
    mocks.tryRemoteAnthropicCount.mockResolvedValue(123)
    const count = await estimateAnthropicRequestTokens(body([{ role: 'user', content: [pdfDocumentBlock] }]))
    expect(mocks.tryRemoteAnthropicCount).toHaveBeenCalledTimes(1)
    expect(count).toBe(123)
  })

  it('counts top-level PDF document omission placeholder on unsupported OpenAI-compatible routes', async () => {
    resolveTo(makeModel({ apiModelId: 'deepseek-chat', capabilities: [] }), openaiProvider())
    const count = await estimateAnthropicRequestTokens(body([{ role: 'user', content: [pdfDocumentBlock] }]))
    expect(mocks.tryRemoteAnthropicCount).not.toHaveBeenCalled()
    // FILE_OVERHEAD alone is 5 (+ ~4 message framing = ~9); the omission placeholder is noticeably larger.
    expect(count).toBeGreaterThan(15)
  })
})
