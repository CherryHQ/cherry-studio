import { describe, expect, it, vi } from 'vitest'

import { MAX_OUTPUT_TOKENS_WIRE_VALUE } from '@shared/utils/outputBudget'

import { createCustomParamsFetch } from '../customParamsFetch'

function createInnerFetch() {
  return vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 204 }))
}

describe('createCustomParamsFetch u32 guard (#26372)', () => {
  it('clamps a huge custom max_tokens to the wire maximum', async () => {
    const innerFetch = createInnerFetch()
    await createCustomParamsFetch(
      innerFetch,
      { max_tokens: 9999998385071 },
      true
    )('https://example.com', {
      method: 'POST',
      body: JSON.stringify({ model: 'deepseek-flash', messages: [] })
    })
    expect(JSON.parse(String(innerFetch.mock.calls[0][1]?.body))).toMatchObject({
      max_tokens: MAX_OUTPUT_TOKENS_WIRE_VALUE
    })
  })

  it('clamps a huge SDK max_tokens on the wire', async () => {
    const innerFetch = createInnerFetch()
    await createCustomParamsFetch(
      innerFetch,
      {},
      true
    )('https://example.com', {
      method: 'POST',
      body: JSON.stringify({ model: 'deepseek-flash', messages: [], max_tokens: 9999998385071 })
    })
    expect(JSON.parse(String(innerFetch.mock.calls[0][1]?.body)).max_tokens).toBe(MAX_OUTPUT_TOKENS_WIRE_VALUE)
  })

  it('drops a non-numeric output budget so the provider default wins', async () => {
    const innerFetch = createInnerFetch()
    await createCustomParamsFetch(
      innerFetch,
      { max_tokens: 'huge' },
      true
    )('https://example.com', { method: 'POST', body: JSON.stringify({ model: 'm', messages: [] }) })
    expect(JSON.parse(String(innerFetch.mock.calls[0][1]?.body))).not.toHaveProperty('max_tokens')
  })

  it('clamps a raw custom max_tokens to the model ceiling when known', async () => {
    const innerFetch = createInnerFetch()
    await createCustomParamsFetch(
      innerFetch,
      { max_tokens: 500000 },
      true,
      undefined,
      393216
    )('https://example.com', {
      method: 'POST',
      body: JSON.stringify({ model: 'deepseek-flash', messages: [] })
    })
    expect(JSON.parse(String(innerFetch.mock.calls[0][1]?.body))).toMatchObject({
      max_tokens: 393216
    })
  })
})
