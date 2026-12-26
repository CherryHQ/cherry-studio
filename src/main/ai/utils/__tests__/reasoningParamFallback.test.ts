import { describe, expect, it, vi } from 'vitest'

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() })
  }
}))

const { DEFER_TOOL_REASONING_CONFLICT_FALLBACK, SKIP_REASONING_PARAM_FALLBACK, withReasoningParamFallback } =
  await import('../reasoningParamFallback')

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

const straightMessage = "The 'reasoning_effort' parameter is not supported by this endpoint."
const curlyMessage = 'The “reasoning_effort” parameter is not supported by this endpoint.'
const curlySingleMessage = 'The ‘reasoning_effort’ parameter is not supported by this endpoint.'
const argumentMessage = 'The reasoning_effort argument is not supported by this endpoint.'
const badReasoning = () => jsonResponse(400, { error: { message: 'Invalid reasoning_effort' } })

describe('withReasoningParamFallback', () => {
  it('returns a successful response untouched', async () => {
    const ok = jsonResponse(200, { ok: true })
    const baseFetch = vi.fn(async () => ok)
    const wrapped = withReasoningParamFallback(baseFetch)

    const result = await wrapped('https://api.example.com/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'gpt-6-luna', reasoning_effort: 'medium' })
    })

    expect(result).toBe(ok)
    expect(baseFetch).toHaveBeenCalledTimes(1)
  })

  it('passes through a 400 that does not blame reasoning parameters', async () => {
    const badModel = jsonResponse(400, { error: { message: 'model `gpt-6-luna` does not exist' } })
    const baseFetch = vi.fn(async () => badModel)
    const wrapped = withReasoningParamFallback(baseFetch)

    const result = await wrapped('https://api.example.com/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'gpt-6-luna', reasoning_effort: 'medium' })
    })

    expect(result).toBe(badModel)
    expect(await result.text()).toContain('does not exist')
    expect(baseFetch).toHaveBeenCalledTimes(1)
  })

  it.each([
    { status: 422, scenario: 'an eligible request', body: JSON.stringify({ reasoning_effort: 'medium' }) },
    { status: 400, scenario: 'malformed JSON', body: '{"reasoning_effort":"medium"' },
    { status: 400, scenario: 'no reasoning fields', body: JSON.stringify({ model: 'gpt-6-luna', messages: [] }) },
    { status: 400, scenario: 'FormData', body: new FormData() },
    { status: 400, scenario: 'an absent body', body: undefined }
  ])('preserves a $status reasoning rejection for $scenario', async ({ status, body }) => {
    const responseBody = { error: { message: curlyMessage } }
    const original = jsonResponse(status, responseBody)
    const baseFetch = vi.fn().mockResolvedValue(original)

    const result = await withReasoningParamFallback(baseFetch)('https://api.example.com/v1/chat/completions', {
      method: 'POST',
      body
    })

    expect(baseFetch).toHaveBeenCalledTimes(1)
    expect(baseFetch.mock.calls[0][1].body).toBe(body)
    expect(result).toBe(original)
    expect(await result.json()).toEqual(responseBody)
  })

  it('passes through a reasoning-related 400 when the request carries no reasoning fields', async () => {
    const rejection = badReasoning()
    const baseFetch = vi.fn(async () => rejection)
    const wrapped = withReasoningParamFallback(baseFetch)

    const result = await wrapped('https://api.example.com/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'gpt-6-luna', messages: [] })
    })

    expect(result).toBe(rejection)
    expect(baseFetch).toHaveBeenCalledTimes(1)
  })

  it('retries once without reasoning fields when the endpoint rejects them', async () => {
    const ok = jsonResponse(200, { choices: [] })
    const baseFetch = vi.fn().mockResolvedValueOnce(badReasoning()).mockResolvedValueOnce(ok)
    const wrapped = withReasoningParamFallback(baseFetch)

    const result = await wrapped('https://api.example.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer key' },
      body: JSON.stringify({
        model: 'gpt-6-luna',
        messages: [{ role: 'user', content: 'hi' }],
        reasoning_effort: 'medium'
      })
    })

    expect(result).toBe(ok)
    expect(baseFetch).toHaveBeenCalledTimes(2)

    const retryInit = baseFetch.mock.calls[1][1] as RequestInit
    expect(retryInit.headers).toEqual({ Authorization: 'Bearer key' })
    const retryBody = JSON.parse(retryInit.body as string)
    expect(retryBody).toEqual({ model: 'gpt-6-luna', messages: [{ role: 'user', content: 'hi' }] })
    expect(retryBody).not.toHaveProperty('reasoning_effort')
  })

  it.each([
    '"reasoning" is not supported',
    "The 'reasoning' field is not supported by this endpoint.",
    'The “reasoning” parameter is not supported by this endpoint.',
    'The reasoning request parameter is not supported by this endpoint.',
    'The ‘reasoning’ parameter is not supported by this endpoint.',
    'The reasoning argument is not supported by this endpoint.',
    'The ‘reasoning.effort’ request argument is invalid.',
    'The “reasoning.effort” request parameter is invalid.'
  ])('strips the responses-format `reasoning` field for %s', async (message) => {
    const ok = jsonResponse(200, {})
    const baseFetch = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(400, { error: { message } }))
      .mockResolvedValueOnce(ok)
    const wrapped = withReasoningParamFallback(baseFetch)

    const result = await wrapped('https://api.example.com/v1/responses', {
      method: 'POST',
      body: JSON.stringify({ model: 'gpt-6-luna', input: [], reasoning: { effort: 'high' } })
    })

    expect(baseFetch).toHaveBeenCalledTimes(2)
    const retryBody = JSON.parse((baseFetch.mock.calls[1][1] as RequestInit).body as string)
    expect(retryBody).toEqual({ model: 'gpt-6-luna', input: [] })
    expect(result).toBe(ok)
  })

  it.each([
    { message: straightMessage },
    { message: "error:'reasoning_effort' parameter is invalid" },
    { message: "('reasoning_effort' parameter is invalid)" },
    { message: 'error:"reasoning_effort" parameter is not supported' },
    { message: 'error:‘reasoning_effort’ parameter is not supported' },
    { message: "('reasoning_effort' argument is invalid)" },
    { message: 'Upstream error: "\'reasoning_effort\' parameter is not supported."' },
    { message: 'The "reasoning_effort" parameter is not supported by this endpoint.' },
    { message: "The 'reasoning_effort' field is not supported by this endpoint." },
    { message: curlySingleMessage },
    { message: 'The ‘reasoning_effort’ field is not supported by this endpoint.' },
    { message: 'The ‘reasoning_effort’ request parameter is invalid.' },
    { message: 'The ‘reasoning_effort’ argument is not supported by this endpoint.' },
    { message: 'The ‘reasoning_effort’ request argument is invalid.' },
    { message: argumentMessage },
    { message: 'The reasoning_effort request argument is not supported by this endpoint.' },
    { message: "The 'reasoning_effort' argument is invalid." },
    { message: 'The "reasoning_effort" request argument is invalid.' },
    { message: 'The `reasoning_effort` argument is invalid.' },
    { message: 'The “reasoning_effort” request argument is invalid.' },
    { message: curlyMessage },
    { message: 'The reasoning_effort request parameter is not supported by this endpoint.' },
    { message: 'The `reasoning_effort` parameter is not supported by this endpoint.' },
    { message: "For model ID: “reasoning”, the 'reasoning_effort' parameter is not supported." },
    {
      message: 'The reasoning_effort parameter is not supported by this endpoint.',
      reasoning: { effort: 'medium' }
    }
  ])('retries after a reasoning parameter rejection: $message', async ({ message, reasoning }) => {
    const requestBody = { model: 'gpt-6-luna', messages: [{ role: 'user', content: 'hi' }] }
    const firstBody = { ...requestBody, reasoning_effort: 'medium', reasoning }
    const headers = { Authorization: 'Bearer key' }
    const reply = { choices: [{ message: { role: 'assistant', content: 'Hello!' } }] }
    const ok = jsonResponse(200, reply)
    const baseFetch = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(400, { error: { message } }))
      .mockResolvedValueOnce(ok)

    const result = await withReasoningParamFallback(baseFetch)('https://api.example.com/v1/chat/completions', {
      method: 'POST',
      headers,
      body: JSON.stringify(firstBody)
    })

    expect(baseFetch).toHaveBeenCalledTimes(2)
    expect(baseFetch.mock.calls[0][1].body).toBe(JSON.stringify(firstBody))
    const retryInit = baseFetch.mock.calls[1][1] as RequestInit
    expect(retryInit.headers).toEqual(headers)
    expect(JSON.parse(retryInit.body as string)).toEqual(requestBody)
    expect(result).toBe(ok)
    expect(await result.json()).toEqual(reply)
  })

  it.each([straightMessage, curlyMessage, curlySingleMessage, argumentMessage])(
    'retries at most once when the stripped request is also rejected after %s',
    async (message) => {
      const secondBody = { error: { message: 'Invalid top_p', param: 'top_p' } }
      const secondRejection = jsonResponse(400, secondBody)
      const baseFetch = vi
        .fn()
        .mockResolvedValueOnce(jsonResponse(400, { error: { message } }))
        .mockResolvedValueOnce(secondRejection)
      const wrapped = withReasoningParamFallback(baseFetch)

      const result = await wrapped('https://api.example.com/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({ model: 'gpt-6-luna', reasoning_effort: 'medium' })
      })

      expect(baseFetch).toHaveBeenCalledTimes(2)
      expect(JSON.parse(baseFetch.mock.calls[1][1].body)).toEqual({ model: 'gpt-6-luna' })
      expect(result).toBe(secondRejection)
      expect(result.status).toBe(400)
      expect(await result.json()).toEqual(secondBody)
    }
  )

  it.each([
    { message: "The 'top_p' parameter is not supported by this endpoint." },
    { message: "The 'max_tokens' parameter is not supported by this endpoint." },
    { message: "The 'store' parameter is not supported by this endpoint." },
    { message: "The 'reasoning_effort_extra' parameter is not supported by this endpoint." },
    { message: "The 'reasoning_effort-v2' parameter is not supported by this endpoint." },
    { message: "The 'top_p' parameter is not supported for model 'reasoning_effort'." },
    { message: "For model 'reasoning_effort', the 'top_p' parameter is not supported." },
    { message: "The 'reasoning_effort' model is not supported by this endpoint." },
    { message: "The model ID 'reasoning_effort' field is invalid." },
    { message: "The model ID 'reasoning_effort' parameter is invalid." },
    { message: "The 'top_p' field is not supported." },
    { message: 'The reasoning_effort_extra request parameter is invalid.' },
    { message: 'The \'reasoning_effort" argument is invalid.' },
    { message: 'The "reasoning_effort\' argument is invalid.' },
    { message: 'The `reasoning_effort" argument is invalid.' },
    { message: "The 'reasoning_effort argument is invalid." },
    { message: 'The reasoning_effort" argument is invalid.' },
    { message: 'The \'reasoning_effort" request argument is invalid.' },
    { message: 'The \'reasoning_effort" parameter is invalid.' },
    { message: 'The “reasoning_effort” is not supported.' },
    { message: 'error:\'reasoning_effort" parameter is invalid' },
    { message: "foo'reasoning_effort' parameter is invalid" },
    { message: 'The “reasoning_effort" parameter is invalid.' },
    { message: 'The “reasoning_effort” request field is invalid.' },
    { message: 'The ‘reasoning_effort’ is not supported.' },
    { message: "The ‘reasoning_effort' parameter is invalid." },
    { message: 'The “reasoning_effort’ parameter is invalid.' },
    { message: 'The ‘reasoning_effort” parameter is invalid.' },
    { message: 'The ‘reasoning_effort’ request field is invalid.' },
    { message: 'The reasoning_effort request field is invalid.' },
    { message: 'The ‘top_p’ parameter is not supported.' },
    { message: 'The top_p argument is not supported.' },
    { message: 'The reasoning_effort_extra argument is invalid.' },
    { param: 'top_p', message: curlySingleMessage },
    { param: 'top_p', message: argumentMessage },
    { message: 'Unsupported parameter for this endpoint.' },
    { param: 'top_p', message: curlyMessage },
    { param: 'top_p', message: straightMessage }
  ])('preserves the original 400 for $message', async (error) => {
    const responseBody = { error }
    const original = jsonResponse(400, responseBody)
    const baseFetch = vi.fn(async () => original)

    const result = await withReasoningParamFallback(baseFetch)('https://api.example.com/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'gpt-6-luna', reasoning_effort: 'medium' })
    })

    expect(baseFetch).toHaveBeenCalledTimes(1)
    expect(result).toBe(original)
    expect(await result.json()).toEqual(responseBody)
  })

  it('never inspects or rewrites a non-string body', async () => {
    const rejection = badReasoning()
    const baseFetch = vi.fn(async () => rejection)
    const wrapped = withReasoningParamFallback(baseFetch)
    const formData = new FormData()

    const result = await wrapped('https://api.example.com/v1/audio/transcriptions', {
      method: 'POST',
      body: formData as unknown as BodyInit
    })

    expect(result).toBe(rejection)
    expect(baseFetch).toHaveBeenCalledTimes(1)
  })

  it('retries on a structured envelope naming reasoning_effort as the rejected parameter', async () => {
    const ok = jsonResponse(200, {})
    const baseFetch = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(400, { error: { param: 'reasoning_effort', message: 'unsupported value' } }))
      .mockResolvedValueOnce(ok)
    const wrapped = withReasoningParamFallback(baseFetch)

    const result = await wrapped('https://api.example.com/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'gpt-6-luna', reasoning_effort: 'xhigh' })
    })

    expect(result).toBe(ok)
    expect(baseFetch).toHaveBeenCalledTimes(2)
  })

  it('retries when a message-only envelope puts the rejection wording before the field name', async () => {
    const ok = jsonResponse(200, {})
    const baseFetch = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(400, { error: { message: 'Unrecognized request argument supplied: reasoning' } })
      )
      .mockResolvedValueOnce(ok)
    const wrapped = withReasoningParamFallback(baseFetch)

    const result = await wrapped('https://api.example.com/v1/responses', {
      method: 'POST',
      body: JSON.stringify({ model: 'gpt-6-luna', input: [], reasoning: { effort: 'high' } })
    })

    expect(result).toBe(ok)
    expect(baseFetch).toHaveBeenCalledTimes(2)
    const retryBody = JSON.parse((baseFetch.mock.calls[1][1] as RequestInit).body as string)
    expect(retryBody).not.toHaveProperty('reasoning')
  })

  it('preserves the original 400 when a structured envelope blames model, even if the model id mentions reasoning', async () => {
    const modelError = jsonResponse(400, {
      error: { param: 'model', message: 'The model `reasoning_effort-v2` does not exist' }
    })
    const baseFetch = vi.fn(async () => modelError)
    const wrapped = withReasoningParamFallback(baseFetch)

    const result = await wrapped('https://api.example.com/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'reasoning_effort-v2', reasoning_effort: 'medium' })
    })

    expect(result).toBe(modelError)
    expect(baseFetch).toHaveBeenCalledTimes(1)
  })

  it('retries a nested structured reasoning path without preserving the rejected field', async () => {
    const ok = jsonResponse(200, {})
    const baseFetch = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(400, {
          error: { param: 'reasoning.effort', message: 'Unsupported value' }
        })
      )
      .mockResolvedValueOnce(ok)
    const result = await withReasoningParamFallback(baseFetch)('https://api.example.com/v1/responses', {
      method: 'POST',
      body: JSON.stringify({ model: 'test-model', input: [], reasoning: { effort: 'high' } })
    })
    expect(result).toBe(ok)
    expect(baseFetch).toHaveBeenCalledTimes(2)
    expect(JSON.parse(baseFetch.mock.calls[1][1].body)).toEqual({ model: 'test-model', input: [] })
  })

  it('drops the encrypted reasoning include on retry and returns the Responses reply', async () => {
    const body = {
      model: 'gpt-6-luna',
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'Hello' }] }],
      store: false,
      reasoning: { effort: 'high' },
      include: ['reasoning.encrypted_content']
    }
    const reply = {
      id: 'resp_1',
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Hi there!' }] }]
    }
    const ok = jsonResponse(200, reply)
    const baseFetch = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(400, { error: { param: 'reasoning.effort', message: 'Unsupported parameter: reasoning.effort' } })
      )
      .mockResolvedValueOnce(ok)

    const result = await withReasoningParamFallback(baseFetch)('https://api.example.com/v1/responses', {
      method: 'POST',
      body: JSON.stringify(body)
    })

    expect(baseFetch).toHaveBeenCalledTimes(2)
    expect(JSON.parse(baseFetch.mock.calls[0][1].body)).toEqual(body)
    expect(JSON.parse(baseFetch.mock.calls[1][1].body)).toEqual({
      model: body.model,
      input: body.input,
      store: false
    })
    expect(result).toBe(ok)
    expect(result.ok).toBe(true)
    expect(await result.json()).toEqual(reply)
  })

  it('keeps other Responses includes in order and returns a second rejection', async () => {
    const body = {
      model: 'gpt-6-luna',
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'Search docs' }] }],
      store: false,
      reasoning: { effort: 'high' },
      include: [
        'reasoning.encrypted_content',
        'web_search_call.action.sources',
        'file_search_call.results',
        'reasoning.encrypted_content'
      ]
    }
    const secondError = { error: { param: 'include', message: 'web_search_call.action.sources is not supported' } }
    const secondRejection = jsonResponse(400, secondError)
    const baseFetch = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(400, { error: { param: 'reasoning.effort', message: 'Unsupported value' } }))
      .mockResolvedValueOnce(secondRejection)

    const result = await withReasoningParamFallback(baseFetch)('https://api.example.com/v1/responses', {
      method: 'POST',
      body: JSON.stringify(body)
    })

    expect(baseFetch).toHaveBeenCalledTimes(2)
    const retryBody = JSON.parse(baseFetch.mock.calls[1][1].body)
    expect(retryBody).not.toHaveProperty('reasoning')
    expect(retryBody.store).toBe(false)
    expect(retryBody.include).toEqual(['web_search_call.action.sources', 'file_search_call.results'])
    expect(result).toBe(secondRejection)
    expect(result.status).toBe(400)
    expect(await result.json()).toEqual(secondError)
  })

  it('returns the original Responses rejection when only the encrypted reasoning include is present', async () => {
    const body = {
      model: 'o3',
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'Hello' }] }],
      store: false,
      include: ['reasoning.encrypted_content']
    }
    const error = { error: { param: 'reasoning.effort', message: 'Unsupported parameter' } }
    const rejection = jsonResponse(400, error)
    const baseFetch = vi.fn(async () => rejection)

    const result = await withReasoningParamFallback(baseFetch)('https://api.example.com/v1/responses', {
      method: 'POST',
      body: JSON.stringify(body)
    })

    expect(baseFetch).toHaveBeenCalledTimes(1)
    expect(result).toBe(rejection)
    expect(await result.json()).toEqual(error)
  })

  it.each([
    "Unsupported reasoning model 'reasoning'.",
    'Invalid model id: reasoning_effort-v2',
    'The requested model ID: `reasoning_effort` is not supported.',
    'Unknown model "reasoning"',
    'The model named ‘reasoning’ is not supported.',
    "The model ID:'reasoning_effort' parameter is invalid.",
    'The model ID ‘reasoning_effort’ parameter is invalid.',
    'The model ID ‘reasoning_effort’ argument is invalid.',
    'The model ID reasoning_effort argument is invalid.',
    'The model named “reasoning” is not supported.',
    'The model ID “reasoning_effort” parameter is invalid.',
    'The model ID “reasoning_effort” field is invalid.',
    'Invalid reasoning_effort-v2',
    'The model "reasoning" is not supported',
    'The model `reasoning_effort` is not supported',
    'The selected model with ID `reasoning_effort` does not support image input'
  ])('preserves message-only model diagnostics: %s', async (message) => {
    const original = jsonResponse(400, { error: { message } })
    const baseFetch = vi.fn(async () => original)
    const result = await withReasoningParamFallback(baseFetch)('https://api.example.com/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'reasoning_effort-v2', reasoning_effort: 'high' })
    })
    expect(baseFetch).toHaveBeenCalledTimes(1)
    expect(result).toBe(original)
    expect(await result.json()).toEqual({ error: { message } })
  })

  it.each([
    'invalid_request_error: reasoning.effort value "none" is not supported',
    "For model ID: 'reasoning_effort', unsupported parameter: 'reasoning_effort'.",
    'For this model: reasoning_effort is not supported.',
    'Invalid reasoning_effort for model with ID `reasoning_effort`.',
    "'reasoning_effort' does not support null",
    "Unsupported value: 'reasoning_effort' does not support 'none' with this model"
  ])('retries field-specific rejected effort values: %s', async (message) => {
    const ok = jsonResponse(200, {})
    const baseFetch = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(400, { error: { message } }))
      .mockResolvedValueOnce(ok)
    const result = await withReasoningParamFallback(baseFetch)('https://api.example.com/v1/responses', {
      method: 'POST',
      body: JSON.stringify({ model: 'test-model', reasoning_effort: 'none', reasoning: { effort: 'none' } })
    })
    expect(baseFetch).toHaveBeenCalledTimes(2)
    expect(result).toBe(ok)
    expect(JSON.parse(baseFetch.mock.calls[1][1].body)).toEqual({ model: 'test-model' })
  })

  it('does not parse the request body on a non-400 response', async () => {
    const parseSpy = vi.spyOn(JSON, 'parse')
    const baseFetch = vi.fn(async () => jsonResponse(200, { ok: true }))
    const wrapped = withReasoningParamFallback(baseFetch)

    await wrapped('https://api.example.com/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'gpt-6-luna', reasoning_effort: 'medium' })
    })

    expect(parseSpy).not.toHaveBeenCalled()
    parseSpy.mockRestore()
  })

  it('never inspects requests without a body', async () => {
    const rejection = badReasoning()
    const baseFetch = vi.fn(async () => rejection)
    const wrapped = withReasoningParamFallback(baseFetch)

    const result = await wrapped('https://api.example.com/v1/models', { method: 'GET' })

    expect(result).toBe(rejection)
    expect(baseFetch).toHaveBeenCalledTimes(1)
  })

  it.each([
    [
      'empty param string',
      { error: { message: 'Invalid reasoning_effort', type: 'invalid_request_error', param: '', code: '' } }
    ],
    ['whitespace param string', { error: { message: 'Invalid reasoning_effort', param: '   ' } }],
    [
      'empty param with valid parameter field',
      { error: { param: '', parameter: 'reasoning_effort', message: 'unsupported value' } }
    ],
    ['string error envelope', { error: 'Invalid reasoning_effort' }],
    ['FastAPI detail string envelope', { detail: 'Invalid reasoning_effort' }],
    ['empty string error with top-level message', { error: '', message: 'Invalid reasoning_effort' }]
  ])('falls back when reasoning rejection uses %s', async (_label, responseBody) => {
    const ok = jsonResponse(200, { choices: [] })
    const baseFetch = vi.fn().mockResolvedValueOnce(jsonResponse(400, responseBody)).mockResolvedValueOnce(ok)
    const wrapped = withReasoningParamFallback(baseFetch)

    const result = await wrapped('https://api.example.com/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'gpt-6-luna', reasoning_effort: 'medium' })
    })

    expect(result).toBe(ok)
    expect(baseFetch).toHaveBeenCalledTimes(2)
    expect(JSON.parse((baseFetch.mock.calls[1][1] as RequestInit).body as string)).toEqual({ model: 'gpt-6-luna' })
  })

  it.each([
    [
      'non-empty model param overrides reasoning message',
      { error: { param: 'model', message: 'Invalid reasoning_effort' } }
    ],
    [
      'empty param still preserves model-subject error',
      { error: { param: '', message: 'The model `reasoning_effort` is not supported' } }
    ],
    ['string error preserves model-subject error', { error: 'The model `reasoning_effort` is not supported' }],
    ['detail string preserves model-subject error', { detail: 'Unknown model "reasoning"' }]
  ])('preserves original 400 when %s', async (_label, responseBody) => {
    const original = jsonResponse(400, responseBody)
    const baseFetch = vi.fn(async () => original)
    const wrapped = withReasoningParamFallback(baseFetch)

    const result = await wrapped('https://api.example.com/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'reasoning_effort-v2', reasoning_effort: 'medium' })
    })

    expect(result).toBe(original)
    expect(baseFetch).toHaveBeenCalledTimes(1)
  })

  it('bypasses the strip-and-retry fallback when SKIP_REASONING_PARAM_FALLBACK is set', async () => {
    const rejection = () =>
      jsonResponse(400, {
        error: { message: "Unsupported value: 'reasoning_effort' does not support 'none' with this model" }
      })
    const init: RequestInit = {
      method: 'POST',
      body: JSON.stringify({ model: 'gpt-6.3-astra', reasoning_effort: 'none' })
    }

    const skippedResponse = rejection()
    const skippedFetch = vi.fn(async () => skippedResponse)
    const skippedResult = await withReasoningParamFallback(skippedFetch)(
      'https://api.example.com/v1/chat/completions',
      { ...init, [SKIP_REASONING_PARAM_FALLBACK]: true }
    )
    expect(skippedFetch).toHaveBeenCalledTimes(1)
    expect(skippedResult).toBe(skippedResponse)

    const ok = jsonResponse(200, { ok: true })
    const normalFetch = vi.fn().mockResolvedValueOnce(rejection()).mockResolvedValueOnce(ok)
    const normalResult = await withReasoningParamFallback(normalFetch)(
      'https://api.example.com/v1/chat/completions',
      init
    )
    expect(normalFetch).toHaveBeenCalledTimes(2)
    expect(normalResult).toBe(ok)
  })

  const defaultConflictMessage =
    "On this model, function tools conflict with the default 'reasoning_effort' in Chat Completions. For reasoning across tool turns, check whether /v1/responses supports your model and settings."
  const legacyConflictMessage = 'Function tools with reasoning_effort are not supported. Set reasoning_effort to none.'

  it.each([
    {
      label: 'nested #30367 conflict with param reasoning_effort',
      responseBody: {
        error: {
          message: defaultConflictMessage,
          type: 'invalid_request_error',
          param: 'reasoning_effort',
          code: 'invalid_parameter'
        }
      }
    },
    {
      label: 'nested legacy #22003 conflict with param reasoning_effort',
      responseBody: {
        error: {
          message: legacyConflictMessage,
          type: 'invalid_request_error',
          param: 'reasoning_effort',
          code: 'invalid_parameter'
        }
      }
    },
    {
      label: 'flat JSON conflict with param reasoning_effort',
      responseBody: {
        message: defaultConflictMessage,
        param: 'reasoning_effort'
      }
    }
  ])('strips reasoning_effort by default on structured tool-reasoning conflict: $label', async ({ responseBody }) => {
    const ok = jsonResponse(200, { choices: [] })
    const baseFetch = vi.fn().mockResolvedValueOnce(jsonResponse(400, responseBody)).mockResolvedValueOnce(ok)
    const wrapped = withReasoningParamFallback(baseFetch)

    const result = await wrapped('https://api.example.com/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        model: 'gpt-6.3-astra',
        reasoning_effort: 'high',
        tools: [{ type: 'function', function: { name: 'fs_read', parameters: { type: 'object' } } }]
      })
    })

    expect(result).toBe(ok)
    expect(baseFetch).toHaveBeenCalledTimes(2)
    expect(JSON.parse((baseFetch.mock.calls[1][1] as RequestInit).body as string)).not.toHaveProperty(
      'reasoning_effort'
    )
  })

  it('does not strip reasoning_effort on message-only tool-reasoning conflict without structured param', async () => {
    const original = jsonResponse(400, { error: legacyConflictMessage })
    const baseFetch = vi.fn(async () => original)
    const wrapped = withReasoningParamFallback(baseFetch)

    const result = await wrapped('https://api.example.com/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        model: 'gpt-6.3-astra',
        reasoning_effort: 'high',
        tools: [{ type: 'function', function: { name: 'fs_read', parameters: { type: 'object' } } }]
      })
    })

    expect(baseFetch).toHaveBeenCalledTimes(1)
    expect(result).toBe(original)
  })

  it.each([
    {
      label: 'nested #30367 conflict with param reasoning_effort',
      responseBody: {
        error: {
          message: defaultConflictMessage,
          type: 'invalid_request_error',
          param: 'reasoning_effort',
          code: 'invalid_parameter'
        }
      }
    },
    {
      label: 'nested legacy #22003 conflict with param reasoning_effort',
      responseBody: {
        error: {
          message: legacyConflictMessage,
          type: 'invalid_request_error',
          param: 'reasoning_effort',
          code: 'invalid_parameter'
        }
      }
    },
    {
      label: 'flat JSON conflict with param reasoning_effort',
      responseBody: {
        message: defaultConflictMessage,
        param: 'reasoning_effort'
      }
    },
    {
      label: 'string error conflict',
      responseBody: { error: legacyConflictMessage }
    }
  ])(
    'does not strip reasoning_effort when DEFER_TOOL_REASONING_CONFLICT_FALLBACK is set: $label',
    async ({ responseBody }) => {
      const original = jsonResponse(400, responseBody)
      const baseFetch = vi.fn(async () => original)
      const wrapped = withReasoningParamFallback(baseFetch)

      const result = await wrapped('https://api.example.com/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({
          model: 'gpt-6.3-astra',
          reasoning_effort: 'high',
          tools: [{ type: 'function', function: { name: 'fs_read', parameters: { type: 'object' } } }]
        }),
        [DEFER_TOOL_REASONING_CONFLICT_FALLBACK]: true
      })

      expect(baseFetch).toHaveBeenCalledTimes(1)
      expect(result).toBe(original)
    }
  )

  it.each([false, true])(
    'still strips reasoning_effort on #24593 invalid parameter errors when tools are present (defer=%s)',
    async (defer) => {
      const ok = jsonResponse(200, { choices: [] })
      const baseFetch = vi
        .fn()
        .mockResolvedValueOnce(
          jsonResponse(400, { error: { message: 'Invalid reasoning_effort', param: 'reasoning_effort' } })
        )
        .mockResolvedValueOnce(ok)
      const wrapped = withReasoningParamFallback(baseFetch)
      const tools = [{ type: 'function', function: { name: 'fs_read', parameters: { type: 'object' } } }]

      const result = await wrapped('https://api.example.com/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({ model: 'gpt-6-luna', reasoning_effort: 'high', tools }),
        ...(defer ? { [DEFER_TOOL_REASONING_CONFLICT_FALLBACK]: true } : {})
      })

      expect(result).toBe(ok)
      expect(baseFetch).toHaveBeenCalledTimes(2)
      const retryBody = JSON.parse((baseFetch.mock.calls[1][1] as RequestInit).body as string)
      expect(retryBody).not.toHaveProperty('reasoning_effort')
      expect(retryBody.tools).toEqual(tools)
    }
  )
})
