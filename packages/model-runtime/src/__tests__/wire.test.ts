import { describe, expect, it } from 'vitest'

import {
  buildCodexRequestHeaders,
  coerceCodexRequestBody,
  defaultAppHeaders,
  mergeHeaders,
  normalizeArkResponsesResponse,
  stripArkUnsupportedIncludes,
  transformLmStudioRequestBody
} from '../wire'

describe('wire helpers', () => {
  it('strips Ark unsupported includes and backfills missing output_text annotations', async () => {
    const body = JSON.stringify({ include: ['reasoning.encrypted_content', 'web_search_call.action.sources'] })
    expect(JSON.parse(stripArkUnsupportedIncludes(body) as string)).toEqual({
      include: ['reasoning.encrypted_content']
    })

    const raw = new Response(
      JSON.stringify({
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'hi' }] }]
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    )
    const normalized = await normalizeArkResponsesResponse('https://ark.cn-beijing.volces.com/api/v3/responses', raw)
    await expect(normalized.json()).resolves.toEqual({
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'hi', annotations: [] }] }]
    })
  })

  it('coerces Codex request bodies and headers cleanly', () => {
    const coerced = JSON.parse(
      coerceCodexRequestBody(JSON.stringify({ max_output_tokens: 100, store: true })) as string
    )
    expect(coerced).toEqual({
      store: false,
      include: ['reasoning.encrypted_content']
    })

    const headers = buildCodexRequestHeaders({ 'x-extra': '1' }, { accessToken: 'tok', accountId: 'acc-1' })
    expect(headers.get('authorization')).toBe('Bearer tok')
    expect(headers.get('chatgpt-account-id')).toBe('acc-1')
    expect(headers.get('OpenAI-Beta')).toBe('responses=experimental')
    expect(headers.get('x-extra')).toBe('1')
  })

  it('strips data URI prefixes for multi-image LM Studio requests only', () => {
    const single = {
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } }] }]
    }
    expect(transformLmStudioRequestBody(single)).toBe(single)

    const multi = {
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
            { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,BBB' } }
          ]
        }
      ]
    }
    expect(transformLmStudioRequestBody(multi).messages[0].content).toEqual([
      { type: 'image_url', image_url: { url: 'AAA' } },
      { type: 'image_url', image_url: { url: 'BBB' } }
    ])
  })

  it('merges headers case-insensitively with defaults', () => {
    expect(
      mergeHeaders(defaultAppHeaders(), { 'X-Title': 'Override', 'user-agent': 'a' }, { 'User-Agent': 'b' })
    ).toEqual({
      'http-referer': 'https://cherry-ai.com',
      'x-title': 'Override',
      'user-agent': 'b'
    })
  })
})
