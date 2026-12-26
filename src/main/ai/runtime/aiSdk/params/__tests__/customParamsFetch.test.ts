import { describe, expect, it, vi } from 'vitest'

import { ENDPOINT_TYPE } from '@shared/data/types/model'

import {
  DEFER_TOOL_REASONING_CONFLICT_FALLBACK,
  SKIP_REASONING_PARAM_FALLBACK
} from '../../../../utils/reasoningParamFallback'
import * as chatBodyRetry from '../../retry/chatBodyRetry'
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
  it('returns the inner fetch unchanged when there are no custom parameters', () => {
    const innerFetch = createInnerFetch()

    expect(createCustomParamsFetch(innerFetch, {}, false, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)).toBe(innerFetch)
  })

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

  it('reuses wrappers for the same inner fetch and serialized custom parameters', () => {
    const innerFetch = createInnerFetch()
    const first = createCustomParamsFetch(innerFetch, { enable_search: true }, false, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    const second = createCustomParamsFetch(innerFetch, { enable_search: true }, false, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)

    expect(second).toBe(first)
    expect(
      createCustomParamsFetch(innerFetch, { enable_search: false }, false, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    ).not.toBe(first)
    expect(
      createCustomParamsFetch(createInnerFetch(), { enable_search: true }, false, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    ).not.toBe(first)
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

  it('converts SDK-serialized max_tokens for namespaced reasoning models on Chat requests without custom params', async () => {
    const innerFetch = createInnerFetch()
    const fetch = createCustomParamsFetch(innerFetch, {}, true)

    await fetch('https://example.com/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'external/gpt-5.6-luna', max_tokens: 32000 })
    })
    await fetch('https://example.com/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'gpt-4o', max_tokens: 4096 })
    })

    expect(JSON.parse(String(innerFetch.mock.calls[0][1]?.body))).toEqual({
      model: 'external/gpt-5.6-luna',
      max_completion_tokens: 32000
    })
    expect(JSON.parse(String(innerFetch.mock.calls[1][1]?.body))).toEqual({
      model: 'gpt-4o',
      max_tokens: 4096
    })
  })

  it('passes a tools-only Chat body through unchanged when nothing modifies it', async () => {
    const innerFetch = createInnerFetch()
    const fetch = createCustomParamsFetch(innerFetch, {}, true)
    const init: RequestInit = {
      method: 'POST',
      body: JSON.stringify({
        model: 'gpt-6.3-astra',
        tools: [{ type: 'function', function: { name: 'fs_read', parameters: { type: 'object' } } }]
      })
    }

    await fetch('https://example.com/v1/chat/completions', init)

    expect(innerFetch).toHaveBeenCalledTimes(1)
    expect(innerFetch.mock.calls[0][1]).toBe(init)
  })

  it('forwards SKIP_REASONING_PARAM_FALLBACK when chat body retry disables reasoning', async () => {
    const innerFetch = createInnerFetch()
    const fetch = createCustomParamsFetch(innerFetch, {}, true)
    const body = {
      model: 'gpt-6.3-astra',
      tools: [{ type: 'function', function: { name: 'fs_read', parameters: { type: 'object' } } }]
    }
    const applySpy = vi.spyOn(chatBodyRetry, 'applyChatBodyRetry').mockImplementation((target) => {
      target.reasoning_effort = 'none'
      return { modified: true, disabledReasoning: true, deferToolReasoningConflict: false }
    })
    try {
      await fetch('https://example.com/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify(body)
      })
    } finally {
      applySpy.mockRestore()
    }

    const forwardedInit = innerFetch.mock.calls[0][1] as RequestInit
    expect(Reflect.get(forwardedInit, SKIP_REASONING_PARAM_FALLBACK)).toBe(true)
    expect(JSON.parse(String(forwardedInit.body))).toEqual({ ...body, reasoning_effort: 'none' })
  })

  it('forwards DEFER_TOOL_REASONING_CONFLICT_FALLBACK without modifying body when outer repair owns the conflict', async () => {
    const innerFetch = createInnerFetch()
    const fetch = createCustomParamsFetch(innerFetch, {}, true)
    const rawBody = JSON.stringify({
      model: 'gpt-6.3-astra',
      reasoning_effort: 'high',
      tools: [{ type: 'function', function: { name: 'fs_read', parameters: { type: 'object' } } }]
    })
    const applySpy = vi.spyOn(chatBodyRetry, 'applyChatBodyRetry').mockReturnValue({
      modified: false,
      disabledReasoning: false,
      deferToolReasoningConflict: true
    })
    try {
      await fetch('https://example.com/v1/chat/completions', {
        method: 'POST',
        body: rawBody
      })
    } finally {
      applySpy.mockRestore()
    }

    const forwardedInit = innerFetch.mock.calls[0][1] as RequestInit
    expect(Reflect.get(forwardedInit, DEFER_TOOL_REASONING_CONFLICT_FALLBACK)).toBe(true)
    expect(Reflect.get(forwardedInit, SKIP_REASONING_PARAM_FALLBACK)).toBeUndefined()
    expect(forwardedInit.body).toBe(rawBody)
  })
})

describe('Anthropic adaptive thinking raw-body guard', () => {
  const diagnostic = {
    name: 'InvalidAdaptiveThinkingBudgetError',
    message:
      'Adaptive thinking does not accept budget_tokens. Remove thinking.budget_tokens, or use enabled thinking if the model supports it.'
  }
  const conflict = { type: 'adaptive', budget_tokens: 2048 }
  const post = { method: 'POST', body: '{"messages":[]}' }

  it.each([2048, 0, -1, null, '2048', true, { tokens: 2048 }])(
    'rejects adaptive with own budget_tokens=%j before transport on every invocation',
    async (budget) => {
      const innerFetch = createInnerFetch()
      const customParams = { thinking: { type: 'adaptive', budget_tokens: budget } }
      const wrapped = createCustomParamsFetch(innerFetch, customParams, false, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
      for (let step = 0; step < 2; step++) {
        await expect(wrapped('https://example.com', post)).rejects.toMatchObject(diagnostic)
      }
      expect(innerFetch).not.toHaveBeenCalled()
      expect(customParams.thinking.budget_tokens).toEqual(budget)
    }
  )

  it('also rejects a conflict supplied by the SDK body after merging', async () => {
    const innerFetch = createInnerFetch()
    const wrapped = createCustomParamsFetch(innerFetch, { unrelated: true }, false, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    await expect(
      wrapped('https://example.com', {
        method: 'post',
        body: JSON.stringify({ thinking: conflict })
      })
    ).rejects.toMatchObject(diagnostic)
    expect(innerFetch).not.toHaveBeenCalled()
  })

  it.each([
    { type: 'adaptive' },
    { type: 'adaptive', display: 'summarized', block_binding: { enabled: true } },
    { type: 'adaptive', budgetTokens: 2048 },
    { type: 'enabled', budget_tokens: 2048 },
    { type: 'disabled' },
    { type: 'between_tools', budget_tokens: 2048 },
    { type: 'Adaptive', budget_tokens: 2048 },
    null,
    [],
    'adaptive',
    false
  ])('preserves existing merged bytes for nonconflicting thinking %j', async (thinking) => {
    const innerFetch = createInnerFetch()
    const wrapped = createCustomParamsFetch(
      innerFetch,
      { thinking, unrelated: 'kept' },
      false,
      ENDPOINT_TYPE.ANTHROPIC_MESSAGES
    )
    await wrapped('https://example.com', post)
    expect(innerFetch.mock.calls[0][1]?.body).toBe(JSON.stringify({ thinking, unrelated: 'kept', messages: [] }))
  })

  it('lets SDK thinking replace the entire invalid raw object', async () => {
    const innerFetch = createInnerFetch()
    const wrapped = createCustomParamsFetch(
      innerFetch,
      { thinking: conflict, unrelated: 1 },
      false,
      ENDPOINT_TYPE.ANTHROPIC_MESSAGES
    )
    const sdkBody = { thinking: { type: 'adaptive', display: 'summarized' }, messages: [] }
    await wrapped('https://example.com', { method: 'POST', body: JSON.stringify(sdkBody) })
    expect(innerFetch.mock.calls[0][1]?.body).toBe(
      '{"thinking":{"type":"adaptive","display":"summarized"},"unrelated":1,"messages":[]}'
    )
    expect(conflict).toEqual({ type: 'adaptive', budget_tokens: 2048 })
  })

  it.each([ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT])(
    'preserves the same raw conflict on %s even when the Anthropic wrapper is cached',
    async (endpoint) => {
      const innerFetch = createInnerFetch()
      const customParams = { thinking: conflict }
      const anthropic = createCustomParamsFetch(innerFetch, customParams, false, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
      const wrapped = createCustomParamsFetch(
        innerFetch,
        customParams,
        endpoint === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpoint
      )
      expect(wrapped).not.toBe(anthropic)
      await wrapped('https://example.com', post)
      expect(innerFetch.mock.calls[0][1]?.body).toBe(
        '{"thinking":{"type":"adaptive","budget_tokens":2048},"messages":[]}'
      )
    }
  )

  it('does not inspect messages, tool inputs, extra_body or task_budget', async () => {
    const innerFetch = createInnerFetch()
    const nested = { thinking: conflict }
    const body = {
      messages: [{ role: 'user', content: [{ type: 'tool_result', content: nested }] }],
      tool_input: nested
    }
    const custom = { extra_body: nested, task_budget: nested }
    await createCustomParamsFetch(
      innerFetch,
      custom,
      false,
      ENDPOINT_TYPE.ANTHROPIC_MESSAGES
    )('https://example.com', {
      method: 'POST',
      body: JSON.stringify(body)
    })
    expect(innerFetch.mock.calls[0][1]?.body).toBe(JSON.stringify({ ...custom, ...body }))
  })

  it.each<RequestInit>([
    { method: 'GET', body: '{"thinking":{"type":"adaptive","budget_tokens":1}}' },
    { method: 'POST', body: new FormData() },
    { method: 'POST', body: 'not-json' },
    ...['null', '[]', 'true', '1', '"text"'].map((body) => ({ method: 'POST', body }))
  ])('passes unsupported request shapes through unchanged: %j', async (init) => {
    const innerFetch = createInnerFetch()
    await createCustomParamsFetch(
      innerFetch,
      { thinking: conflict },
      false,
      ENDPOINT_TYPE.ANTHROPIC_MESSAGES
    )('https://example.com', init)
    expect(innerFetch.mock.calls[0][1]).toBe(init)
  })

  it('propagates the inner transport error unchanged', async () => {
    const failure = new Error('transport failed')
    const innerFetch = createInnerFetch().mockRejectedValue(failure)
    await expect(
      createCustomParamsFetch(
        innerFetch,
        { thinking: { type: 'adaptive' } },
        false,
        ENDPOINT_TYPE.ANTHROPIC_MESSAGES
      )('https://example.com', post)
    ).rejects.toBe(failure)
  })

  it('uses the original custom-parameter snapshot after the caller mutates it', async () => {
    const innerFetch = createInnerFetch()
    const custom = { thinking: { type: 'adaptive' }, unrelated: 'original' }
    const wrapped = createCustomParamsFetch(innerFetch, custom, false, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    Object.assign(custom.thinking, { budget_tokens: 2048 })
    custom.unrelated = 'mutated'
    await wrapped('https://example.com', post)
    expect(innerFetch.mock.calls[0][1]?.body).toBe(
      '{"thinking":{"type":"adaptive"},"unrelated":"original","messages":[]}'
    )
  })
})
