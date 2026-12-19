import { describe, expect, it, vi } from 'vitest'

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() })
  }
}))

const { withReasoningParamFallback } = await import('../reasoningParamFallback')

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

  describe('model context prefix before explicit reasoning parameter rejection (#28025)', () => {
    it.each([
      'Model "reasoning": The reasoning_effort request parameter is not supported.',
      'Model "reasoning": reasoning_effort request parameter is not supported.',
      'Model "reasoning": The \'reasoning_effort\' parameter is not supported.',
      'Model "reasoning": The "reasoning_effort" field is not supported.',
      'Model "reasoning": The “reasoning_effort” parameter is not supported.',
      'For model "reasoning", the reasoning_effort request parameter is not supported.',
      'Model "reasoning": reasoning.effort value "high" is not supported.'
    ])('retries chat completion without reasoning_effort for %s', async (message) => {
      const ok = jsonResponse(200, { choices: [] })
      const baseFetch = vi
        .fn()
        .mockResolvedValueOnce(jsonResponse(400, { error: { message } }))
        .mockResolvedValueOnce(ok)

      const result = await withReasoningParamFallback(baseFetch)('https://api.example.com/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({ model: 'reasoning', reasoning_effort: 'medium' })
      })

      expect(result).toBe(ok)
      expect(baseFetch).toHaveBeenCalledTimes(2)
      expect(JSON.parse((baseFetch.mock.calls[0][1] as RequestInit).body as string)).toEqual({
        model: 'reasoning',
        reasoning_effort: 'medium'
      })
      expect(JSON.parse((baseFetch.mock.calls[1][1] as RequestInit).body as string)).toEqual({
        model: 'reasoning'
      })
    })

    it('retries responses request without reasoning after a model context prefix', async () => {
      const ok = jsonResponse(200, { output: [] })
      const baseFetch = vi
        .fn()
        .mockResolvedValueOnce(
          jsonResponse(400, {
            error: { message: 'Model "reasoning": The reasoning request parameter is not supported.' }
          })
        )
        .mockResolvedValueOnce(ok)

      const result = await withReasoningParamFallback(baseFetch)('https://api.example.com/v1/responses', {
        method: 'POST',
        body: JSON.stringify({ model: 'reasoning', input: [], reasoning: { effort: 'high' } })
      })

      expect(result).toBe(ok)
      expect(baseFetch).toHaveBeenCalledTimes(2)
      expect(JSON.parse((baseFetch.mock.calls[1][1] as RequestInit).body as string)).toEqual({
        model: 'reasoning',
        input: []
      })
    })

    it('retries at most once when the stripped retry is also rejected after a model context prefix', async () => {
      const secondBody = { error: { message: 'Invalid top_p', param: 'top_p' } }
      const secondRejection = jsonResponse(400, secondBody)
      const baseFetch = vi
        .fn()
        .mockResolvedValueOnce(
          jsonResponse(400, {
            error: { message: 'Model "reasoning": The reasoning_effort request parameter is not supported.' }
          })
        )
        .mockResolvedValueOnce(secondRejection)

      const result = await withReasoningParamFallback(baseFetch)('https://api.example.com/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({ model: 'reasoning', reasoning_effort: 'medium' })
      })

      expect(baseFetch).toHaveBeenCalledTimes(2)
      expect(JSON.parse((baseFetch.mock.calls[1][1] as RequestInit).body as string)).toEqual({
        model: 'reasoning'
      })
      expect(result).toBe(secondRejection)
      expect(result.status).toBe(400)
      expect(await result.json()).toEqual(secondBody)
    })

    it.each([
      { message: 'The model ID reasoning_effort request parameter is invalid.' },
      { message: 'The model "reasoning" parameter is invalid.' },
      { message: 'Model "reasoning": The model ID \'reasoning_effort\' parameter is invalid.' },
      { message: 'Model "reasoning": The model "reasoning" is not supported.' },
      { message: 'Model "reasoning": The model "reasoning" parameter is invalid.' },
      { param: 'model', message: 'Model "reasoning": The reasoning_effort request parameter is not supported.' }
    ])('preserves original 400 when rejection blames model subject: %j', async (error) => {
      const responseBody = { error }
      const original = jsonResponse(400, responseBody)
      const baseFetch = vi.fn(async () => original)

      const result = await withReasoningParamFallback(baseFetch)('https://api.example.com/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({ model: 'reasoning', reasoning_effort: 'medium' })
      })

      expect(baseFetch).toHaveBeenCalledTimes(1)
      expect(result).toBe(original)
      expect(await result.json()).toEqual(responseBody)
    })

    it.each([
      {
        label: 'model-prefixed quoted response_format echo (double + curly inner quotes)',
        requestBody: {
          model: 'reasoning',
          reasoning_effort: 'medium',
          response_format: 'The “reasoning_effort” field is not supported'
        },
        responseBody: {
          error: {
            message:
              'Model "reasoning": Invalid value for \'response_format\': "The “reasoning_effort” field is not supported"'
          }
        }
      },
      {
        label: 'model-prefixed quoted response_format echo (single quotes + apostrophe)',
        requestBody: {
          model: 'reasoning',
          reasoning_effort: 'medium',
          response_format: "The “reasoning_effort” field isn't supported"
        },
        responseBody: {
          error: {
            message: "Model \"reasoning\": Invalid response_format: 'The “reasoning_effort” field isn't supported'"
          }
        }
      },
      {
        label: 'model-prefixed backtick-quoted response_format echo',
        requestBody: {
          model: 'reasoning',
          reasoning_effort: 'medium',
          response_format: 'The “reasoning_effort” parameter is not supported'
        },
        responseBody: {
          error: {
            message: 'Model "reasoning": Invalid response_format: `The “reasoning_effort” parameter is not supported`'
          }
        }
      },
      {
        label: 'model-prefixed quoted JSON echo in response_format',
        requestBody: {
          model: 'reasoning',
          reasoning_effort: 'medium',
          response_format: '{"error":{"message":"The reasoning_effort request parameter is not supported."}}'
        },
        responseBody: {
          error: {
            message:
              'Model "reasoning": Invalid value for \'response_format\': "{"error":{"message":"The reasoning_effort request parameter is not supported."}}"'
          }
        }
      },
      {
        label: 'model-prefixed bracketed body["response_format"] diagnostic with unquoted JSON echo',
        requestBody: {
          model: 'reasoning',
          reasoning_effort: 'medium',
          response_format: '{"error":{"message":"Invalid reasoning_effort"}}'
        },
        responseBody: {
          error: {
            message:
              'Model "reasoning": Expected object for body["response_format"]: {"error":{"message":"Invalid reasoning_effort"}}'
          }
        }
      },
      {
        label: 'unprefixed quoted response_format echo',
        requestBody: {
          model: 'gpt-6-luna',
          reasoning_effort: 'medium',
          response_format: 'The “reasoning_effort” field is not supported'
        },
        responseBody: {
          error: {
            message: 'Invalid value for \'response_format\': "The “reasoning_effort” field is not supported"'
          }
        }
      },
      {
        label: 'unprefixed bracketed body["response_format"] diagnostic',
        requestBody: {
          model: 'gpt-6-luna',
          reasoning_effort: 'medium',
          response_format: '{"error":{"message":"Invalid reasoning_effort"}}'
        },
        responseBody: {
          error: {
            message: 'Expected object for body["response_format"]: {"error":{"message":"Invalid reasoning_effort"}}'
          }
        }
      },
      {
        label: 'FastAPI detail array blaming response_format with echoed input',
        requestBody: {
          model: 'reasoning',
          reasoning_effort: 'medium',
          response_format: 'The “reasoning_effort” field is not supported'
        },
        responseBody: {
          detail: [
            {
              loc: ['body', 'response_format'],
              msg: 'Input should be a valid dictionary',
              input: 'The “reasoning_effort” field is not supported'
            }
          ]
        }
      },
      {
        label: 'upstream quoted diagnostic enclosing non-reasoning parameter echo',
        requestBody: {
          model: 'reasoning',
          reasoning_effort: 'medium',
          response_format: 'invalid'
        },
        responseBody: {
          error: {
            message:
              'Upstream error: "Invalid value for \'response_format\': \\"The \'reasoning_effort\' parameter is not supported\\""'
          }
        }
      },
      {
        label: 'noun-first aspect blame echoing serialized structured error in response_format',
        requestBody: {
          model: 'reasoning',
          reasoning_effort: 'medium',
          response_format: '{"error":{"param":"reasoning_effort"}}'
        },
        responseBody: {
          error: {
            message: 'Invalid response_format type: {"error":{"param":"reasoning_effort"}}'
          }
        }
      },
      {
        label: 'generic rejection echoing serialized structured error matching surviving request value',
        requestBody: {
          model: 'reasoning',
          reasoning_effort: 'medium',
          response_format: '{"error":{"param":"reasoning_effort"}}'
        },
        responseBody: {
          error: {
            message: 'Rejected value: {"error":{"param":"reasoning_effort"}}'
          }
        }
      },
      {
        label: 'instructions-blamed rejection echoing serialized structured reasoning error',
        requestBody: {
          model: 'gpt-4o',
          reasoning: { effort: 'high' },
          instructions:
            '{"error":{"param":"reasoning_effort","message":"The reasoning_effort request parameter is not supported."}}'
        },
        responseBody: {
          error: {
            message:
              'Invalid instructions: {"error":{"param":"reasoning_effort","message":"The reasoning_effort request parameter is not supported."}}'
          }
        }
      },
      {
        label: 'OpenRouter metadata.raw echoing surviving response_format value',
        requestBody: {
          model: 'gpt-4o',
          reasoning_effort: 'medium',
          response_format: '{"error":{"param":"reasoning_effort"}}'
        },
        responseBody: {
          error: {
            message: 'Provider returned error',
            code: 400,
            metadata: {
              raw: '{"error":{"param":"reasoning_effort"}}',
              provider_name: 'OpenAI'
            }
          }
        }
      },
      {
        label: 'OpenRouter envelope blaming response_format in outer message with reasoning payload in metadata.raw',
        requestBody: {
          model: 'gpt-4o',
          reasoning_effort: 'medium',
          response_format: 'invalid'
        },
        responseBody: {
          error: {
            message: 'Invalid response_format',
            code: 400,
            metadata: {
              raw: '{"error":{"param":"reasoning_effort","message":"The reasoning_effort request parameter is not supported."}}',
              provider_name: 'OpenAI'
            }
          }
        }
      }
    ])('preserves original 400 and performs one fetch for $label', async ({ requestBody, responseBody }) => {
      const original = jsonResponse(400, responseBody)
      const baseFetch = vi.fn().mockResolvedValue(original)
      const serializedBody = JSON.stringify(requestBody)

      const result = await withReasoningParamFallback(baseFetch)('https://api.example.com/v1/chat/completions', {
        method: 'POST',
        body: serializedBody
      })

      expect(baseFetch).toHaveBeenCalledTimes(1)
      expect(baseFetch.mock.calls[0][1].body).toBe(serializedBody)
      expect(result).toBe(original)
      expect(await result.json()).toEqual(responseBody)
    })

    it.each([
      {
        label: 'model-prefixed multi-word quoted effort value',
        requestBody: { model: 'reasoning', reasoning_effort: 'very high' },
        responseBody: { error: { message: 'Model "reasoning": reasoning.effort value "very high" is not supported.' } }
      },
      {
        label: 'model-prefixed rejection mentioning surviving stream=true context',
        requestBody: { model: 'reasoning', stream: true, reasoning_effort: 'medium' },
        responseBody: {
          error: { message: 'Model "reasoning": The \'reasoning_effort\' parameter is not supported when stream=true.' }
        }
      },
      {
        label: 'unprefixed rejection mentioning surviving stream=true context',
        requestBody: { model: 'gpt-6-luna', stream: true, reasoning_effort: 'medium' },
        responseBody: {
          error: { message: "The 'reasoning_effort' parameter is not supported when stream=true." }
        }
      },
      {
        label: 'streaming relay envelope with embedded reasoning rejection',
        requestBody: { model: 'gpt-6-luna', stream: true, reasoning_effort: 'medium' },
        responseBody: {
          error: { message: 'Error streaming response: {"error":{"message":"Invalid reasoning_effort"}}' }
        }
      },
      {
        label: 'FastAPI detail array blaming reasoning_effort',
        requestBody: { model: 'reasoning', reasoning_effort: 'medium' },
        responseBody: {
          detail: [{ loc: ['body', 'reasoning_effort'], msg: 'Invalid reasoning_effort', input: 'medium' }]
        }
      },
      {
        label: 'gateway-relayed upstream JSON rejection inside error.message',
        requestBody: { model: 'gpt-6-luna', reasoning_effort: 'medium' },
        responseBody: {
          error: {
            message: `Error from provider(OpenAI,gpt-4o: 400): ${JSON.stringify(
              {
                error: {
                  message: 'Unrecognized request argument supplied: reasoning_effort',
                  type: 'invalid_request_error'
                }
              },
              null,
              2
            )}`,
            type: 'api_error',
            code: 'provider_response_error'
          }
        }
      },
      {
        label: 'Upstream error quoting a full diagnostic sentence with leading article',
        requestBody: { model: 'gpt-6-luna', reasoning_effort: 'medium' },
        responseBody: {
          error: {
            message: 'Upstream error: "The \'reasoning_effort\' parameter is not supported."'
          }
        }
      },
      {
        label: 'Error prefix quoting a complete reasoning diagnostic',
        requestBody: { model: 'gpt-6-luna', reasoning_effort: 'medium' },
        responseBody: {
          error: {
            message: 'Error: "\'reasoning_effort\' parameter is not supported."'
          }
        }
      },
      {
        label: 'OpenRouter envelope carrying upstream reasoning rejection in error.metadata.raw',
        requestBody: { model: 'gpt-4o', reasoning_effort: 'medium' },
        responseBody: {
          error: {
            message: 'Provider returned error',
            code: 400,
            metadata: {
              raw: JSON.stringify({
                error: {
                  param: 'reasoning_effort',
                  message: 'The reasoning_effort request parameter is not supported.'
                }
              }),
              provider_name: 'OpenAI'
            }
          }
        }
      },
      {
        label: 'CCR-relayed OpenRouter envelope with upstream reasoning rejection in error.metadata.raw',
        requestBody: { model: 'gpt-4o', reasoning_effort: 'medium' },
        responseBody: {
          error: {
            message: `Error from provider(openrouter,gpt-4o: 400): ${JSON.stringify({
              error: {
                message: 'Provider returned error',
                code: 400,
                metadata: {
                  raw: JSON.stringify({
                    error: {
                      param: 'reasoning_effort',
                      message: 'The reasoning_effort request parameter is not supported.'
                    }
                  }),
                  provider_name: 'OpenAI'
                }
              }
            })}`
          }
        }
      }
    ])('still retries once without reasoning_effort for $label', async ({ requestBody, responseBody }) => {
      const ok = jsonResponse(200, { choices: [] })
      const baseFetch = vi.fn().mockResolvedValueOnce(jsonResponse(400, responseBody)).mockResolvedValueOnce(ok)
      const expectedRetryBody = { ...requestBody } as Record<string, unknown>
      delete expectedRetryBody.reasoning_effort

      const result = await withReasoningParamFallback(baseFetch)('https://api.example.com/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify(requestBody)
      })

      expect(baseFetch).toHaveBeenCalledTimes(2)
      expect(JSON.parse((baseFetch.mock.calls[1][1] as RequestInit).body as string)).toEqual(expectedRetryBody)
      expect(result).toBe(ok)
    })

    it.each([
      {
        label: 'Responses instructions matching relayed explicit reasoning-error JSON',
        url: 'https://api.example.com/v1/responses',
        requestBody: {
          model: 'gpt-4o',
          input: [{ role: 'user', content: [{ type: 'input_text', text: 'Hi' }] }],
          instructions:
            '{"error":{"param":"reasoning_effort","message":"The reasoning_effort request parameter is not supported."}}',
          reasoning: { effort: 'high' }
        },
        strippedKey: 'reasoning'
      },
      {
        label: 'Responses string input matching relayed explicit reasoning-error JSON',
        url: 'https://api.example.com/v1/responses',
        requestBody: {
          model: 'gpt-4o',
          input:
            '{"error":{"param":"reasoning_effort","message":"The reasoning_effort request parameter is not supported."}}',
          reasoning: { effort: 'high' }
        },
        strippedKey: 'reasoning'
      },
      {
        label: 'prompt field matching relayed explicit reasoning-error JSON',
        url: 'https://api.example.com/v1/chat/completions',
        requestBody: {
          model: 'gpt-4o',
          prompt:
            '{"error":{"param":"reasoning_effort","message":"The reasoning_effort request parameter is not supported."}}',
          reasoning_effort: 'high'
        },
        strippedKey: 'reasoning_effort'
      },
      {
        label: 'nested message content matching relayed explicit reasoning-error JSON',
        url: 'https://api.example.com/v1/chat/completions',
        requestBody: {
          model: 'gpt-4o',
          extra_body: {
            messages: [
              {
                role: 'user',
                content:
                  '{"error":{"param":"reasoning_effort","message":"The reasoning_effort request parameter is not supported."}}'
              }
            ]
          },
          reasoning_effort: 'high'
        },
        strippedKey: 'reasoning_effort'
      }
    ])(
      'retries when free-form content coincides with relayed reasoning JSON: $label',
      async ({ url, requestBody, strippedKey }) => {
        const ok = jsonResponse(200, { ok: true })
        const relayedError =
          '{"error":{"param":"reasoning_effort","message":"The reasoning_effort request parameter is not supported."}}'
        const baseFetch = vi
          .fn()
          .mockResolvedValueOnce(
            jsonResponse(400, {
              error: {
                message: `Error from provider(OpenAI,gpt-4o: 400): ${relayedError}`
              }
            })
          )
          .mockResolvedValueOnce(ok)
        const expectedRetryBody = { ...requestBody } as Record<string, unknown>
        delete expectedRetryBody[strippedKey]

        const result = await withReasoningParamFallback(baseFetch)(url, {
          method: 'POST',
          body: JSON.stringify(requestBody)
        })

        expect(baseFetch).toHaveBeenCalledTimes(2)
        expect(JSON.parse((baseFetch.mock.calls[1][1] as RequestInit).body as string)).toEqual(expectedRetryBody)
        expect(result).toBe(ok)
      }
    )
  })
})
