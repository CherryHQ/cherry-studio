import { describe, expect, it } from 'vitest'

import { createGatewayWithImageModel } from '../gateway/gatewayProvider'

const okResponse = () =>
  Response.json({
    content: [{ type: 'text', text: 'ok' }],
    finishReason: { unified: 'stop', raw: 'stop' },
    usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } }
  })

async function captureLanguageModelRequest(baseURL: string, headers?: Record<string, string>) {
  const requests: { url: string; headers: Headers }[] = []
  const provider = createGatewayWithImageModel({
    apiKey: 'test-key',
    baseURL,
    ...(headers ? { headers } : {}),
    fetch: async (input, init) => {
      requests.push({ url: String(input), headers: new Headers(init?.headers) })
      return okResponse()
    }
  })
  await provider.languageModel('openai/gpt-6-luna').doGenerate({
    prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]
  })
  expect(requests).toHaveLength(1)
  return requests[0]
}

describe('createGatewayWithImageModel baseURL migration', () => {
  it.each([
    'https://ai-gateway.vercel.sh/v1/ai',
    'https://ai-gateway.vercel.sh/v1/ai/',
    'https://ai-gateway.vercel.sh/v1/ai///',
    'https://ai-gateway.vercel.sh:443/v1/ai',
    'https://ai-gateway.vercel.sh:443/v1/ai/',
    'https://AI-GATEWAY.VERCEL.SH:443/v1/ai'
  ])('migrates legacy official baseURL %s to /v3/ai', async (baseURL) => {
    const req = await captureLanguageModelRequest(baseURL)
    expect(req.url).toBe('https://ai-gateway.vercel.sh/v3/ai/language-model')
    expect(req.headers.get('authorization')).toBe('Bearer test-key')
  })

  it.each([
    ['https://gateway.test/v1/ai', 'https://gateway.test/v1/ai/language-model'],
    ['https://gateway.test:443/v1/ai', 'https://gateway.test:443/v1/ai/language-model'],
    ['https://ai-gateway.vercel.sh:8443/v1/ai', 'https://ai-gateway.vercel.sh:8443/v1/ai/language-model'],
    ['http://ai-gateway.vercel.sh/v1/ai', 'http://ai-gateway.vercel.sh/v1/ai/language-model'],
    ['http://ai-gateway.vercel.sh:443/v1/ai', 'http://ai-gateway.vercel.sh:443/v1/ai/language-model'],
    ['https://ai-gateway.vercel.sh/v1/ai?foo=1', 'https://ai-gateway.vercel.sh/v1/ai?foo=1/language-model'],
    ['https://ai-gateway.vercel.sh/v1/ai#frag', 'https://ai-gateway.vercel.sh/v1/ai#frag/language-model'],
    ['https://user:pass@ai-gateway.vercel.sh/v1/ai', 'https://user:pass@ai-gateway.vercel.sh/v1/ai/language-model'],
    ['https://ai-gateway.vercel.sh/v1/ai/extra', 'https://ai-gateway.vercel.sh/v1/ai/extra/language-model']
  ])('preserves non-legacy baseURL %s and Authorization headers', async (baseURL, expectedUrl) => {
    const defaultAuth = await captureLanguageModelRequest(baseURL)
    expect(defaultAuth.url).toBe(expectedUrl)
    expect(defaultAuth.headers.get('authorization')).toBe('Bearer test-key')

    const customAuth = await captureLanguageModelRequest(baseURL, {
      Authorization: 'Bearer custom-proxy-token'
    })
    expect(customAuth.url).toBe(expectedUrl)
    expect(customAuth.headers.get('authorization')).toBe('Bearer custom-proxy-token')
  })

  it('does not throw when given a malformed baseURL', async () => {
    const req = await captureLanguageModelRequest('not a url')
    expect(req.url).toBe('not a url/language-model')
    expect(req.headers.get('authorization')).toBe('Bearer test-key')
  })
})
