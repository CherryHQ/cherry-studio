import { describe, expect, it, vi } from 'vitest'

import { createCustomParamsFetch, selectCustomBodyParameters } from '../customParamsFetch'

function createInnerFetch() {
  return vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 204 }))
}

describe('selectCustomBodyParameters', () => {
  it('keeps flat parameters and excludes SDK and raw-provider namespaces regardless of value shape', () => {
    expect(
      selectCustomBodyParameters(
        {
          openai: 'invalid-namespace-value',
          cherryin: false,
          enable_search: true,
          custom_snake_case: { nested: 'value' }
        },
        { openai: {} },
        'cherryin'
      )
    ).toEqual({
      enable_search: true,
      custom_snake_case: { nested: 'value' }
    })
  })
})

describe('createCustomParamsFetch', () => {
  it('passes non-POST requests through unchanged', async () => {
    const innerFetch = createInnerFetch()
    const init: RequestInit = { method: 'GET' }

    await createCustomParamsFetch(innerFetch, { enable_search: true })('https://example.com', init)

    expect(innerFetch).toHaveBeenCalledWith('https://example.com', init)
  })

  it('passes non-string request bodies through unchanged', async () => {
    const innerFetch = createInnerFetch()
    const body = new FormData()
    const init: RequestInit = { method: 'POST', body }

    await createCustomParamsFetch(innerFetch, { enable_search: true })('https://example.com', init)

    expect(innerFetch).toHaveBeenCalledWith('https://example.com', init)
  })

  it('passes invalid JSON request bodies through unchanged', async () => {
    const innerFetch = createInnerFetch()
    const init: RequestInit = { method: 'POST', body: 'not-json{{{' }

    await createCustomParamsFetch(innerFetch, { enable_search: true })('https://example.com', init)

    expect(innerFetch).toHaveBeenCalledWith('https://example.com', init)
  })

  it.each(['null', '[]', 'true'])('passes non-object JSON body %s through unchanged', async (body) => {
    const innerFetch = createInnerFetch()
    const init: RequestInit = { method: 'POST', body }

    await createCustomParamsFetch(innerFetch, { enable_search: true })('https://example.com', init)

    expect(innerFetch).toHaveBeenCalledWith('https://example.com', init)
  })

  it('injects custom parameters at lower precedence than SDK-produced fields', async () => {
    const innerFetch = createInnerFetch()
    const wrappedFetch = createCustomParamsFetch(innerFetch, {
      model: 'custom-model',
      store: false,
      enable_search: true
    })

    await wrappedFetch('https://example.com', {
      method: 'POST',
      body: JSON.stringify({ model: 'sdk-model', store: true, messages: [] })
    })

    const forwardedInit = innerFetch.mock.calls[0][1] as RequestInit
    expect(JSON.parse(forwardedInit.body as string)).toEqual({
      model: 'sdk-model',
      store: true,
      enable_search: true,
      messages: []
    })
  })

  describe('Chat tool_choice', () => {
    const lookup = { name: 'lookup', parameters: { type: 'object' } }
    const tools = [{ type: 'function', function: lookup }]

    async function post(custom: Record<string, unknown>, body: Record<string, unknown>) {
      const innerFetch = createInnerFetch()
      const fetch = createCustomParamsFetch(innerFetch, custom, true)
      await fetch('https://example.com/v1/chat/completions', { method: 'POST', body: JSON.stringify(body) })
      return JSON.parse(String(innerFetch.mock.calls[0][1]?.body))
    }

    it.each(['auto', 'none', 'required', { type: 'function', function: { name: 'lookup' } }])(
      'omits custom %j only when the merged request has no tools or functions',
      async (choice) => {
        const custom = { tool_choice: choice }
        expect(await post(custom, {})).toEqual({})
        expect(await post(custom, { tools: [] })).toEqual({ tools: [] })
        expect(await post(custom, { tools })).toEqual({ ...custom, tools })
        expect(await post({ ...custom, tools }, {})).toEqual({ ...custom, tools })
        expect(await post({ ...custom, functions: [lookup] }, {})).toEqual({ ...custom, functions: [lookup] })
      }
    )

    it('preserves an SDK choice even without tools', async () => {
      expect(await post({ tool_choice: 'auto' }, { tool_choice: 'none' })).toEqual({ tool_choice: 'none' })
    })
  })

  it.each([
    { custom: { max_tokens: 4096 }, sdk: { max_completion_tokens: 8192 } },
    { custom: { max_completion_tokens: 8192 }, sdk: { max_tokens: 4096 } },
    { custom: {}, sdk: { max_tokens: 4096, max_completion_tokens: 8192 } }
  ])('keeps one completion budget in the final Chat body for $custom and $sdk', async ({ custom, sdk }) => {
    const innerFetch = createInnerFetch()
    await createCustomParamsFetch(
      innerFetch,
      custom,
      true
    )('https://example.com/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'gpt-4o', ...sdk })
    })
    expect(JSON.parse(String(innerFetch.mock.calls[0][1]?.body))).toEqual({
      model: 'gpt-4o',
      max_completion_tokens: 8192
    })
  })
})
