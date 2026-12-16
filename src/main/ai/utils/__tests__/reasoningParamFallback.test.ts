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

  const echoed = 'The “reasoning_effort” field is not supported'
  it.each([
    [echoed, `Invalid type for 'response_format': ${echoed}`],
    [echoed, `Invalid value for 'response_format': "${echoed}"`],
    [echoed, `Invalid 'response_format' value: '${echoed}'`],
    [echoed, `Invalid response_format: \`${echoed}\``],
    [echoed, `Invalid response_format: “${echoed}”`],
    [echoed, `Invalid response_format: ‘${echoed}’`],
    [
      'The "reasoning_effort" field is not supported',
      String.raw`Invalid response_format: "The \"reasoning_effort\" field is not supported"`
    ],
    ['Invalid reasoning_effort', 'Invalid response_format: "Invalid reasoning_effort"'],
    [
      'Unrecognized request argument supplied: reasoning',
      'Invalid response_format: "Unrecognized request argument supplied: reasoning"'
    ],
    [
      "The 'reasoning_effort' parameter is not supported.",
      `Invalid value "The 'reasoning_effort' parameter is not supported." for parameter 'response_format'`
    ],
    [
      "The “reasoning_effort” field isn't supported",
      "Invalid response_format: 'The “reasoning_effort” field isn't supported'"
    ],
    ["It's invalid reasoning_effort", "Invalid response_format: 'It's invalid reasoning_effort'"],
    [
      echoed,
      { detail: [{ loc: ['body', 'response_format'], msg: 'Input should be a valid dictionary', input: echoed }] }
    ]
  ] as const)('preserves a response_format error echoing %s in %j', async (value, diagnostic) => {
    const envelope = typeof diagnostic === 'string' ? { error: { message: diagnostic } } : diagnostic
    const original = jsonResponse(400, envelope)
    const baseFetch = vi.fn().mockResolvedValue(original)
    const body = JSON.stringify({ reasoning_effort: 'medium', response_format: value })

    const result = await withReasoningParamFallback(baseFetch)('https://api.example.com/v1/chat/completions', {
      method: 'POST',
      body
    })

    expect(baseFetch).toHaveBeenCalledTimes(1)
    expect(baseFetch.mock.calls[0][1].body).toBe(body)
    expect(result).toBe(original)
    expect(await result.json()).toEqual(envelope)
  })

  const invalid = 'Invalid reasoning_effort'
  const effortError = { loc: ['body', 'reasoning_effort'], msg: invalid, input: 'medium' }
  const formatError = { loc: ['body', 'response_format'], msg: `Invalid response_format: "${echoed}"` }

  const upstream = { message: 'Unrecognized request argument supplied: reasoning', type: 'invalid_request_error' }
  const relay = (message: string) => JSON.stringify({ error: { message } })
  const providerMessage = `Error from provider(OpenAI,gpt-4o: 400): ${JSON.stringify({ error: upstream }, null, 2)}`
  const effortJson = relay(invalid)
  const upstreamJson = JSON.stringify({ error: upstream })

  it.each([
    "Invalid type for 'response_format'",
    "Expected object for 'response_format'",
    'response_format must be an object',
    'Failed to parse response_format',
    "Invalid schema for 'response_format'",
    'Expected object for body.response_format',
    'Invalid type for response_format["type"]',
    "Failed to parse response_format['type']",
    "Expected string for 'model'",
    "Invalid type for 'model'",
    "Invalid schema for 'top_p'",
    "Missing required 'messages'"
  ])('preserves the original 400 when %s precedes a reasoning error echo', async (diagnostic) => {
    const message = `${diagnostic}: ${effortJson}`
    const original = jsonResponse(400, { error: { message } })
    const baseFetch = vi.fn().mockResolvedValue(original)
    const body = JSON.stringify({ model: 'gpt-4o', reasoning_effort: 'medium', response_format: effortJson })

    const result = await withReasoningParamFallback(baseFetch)('https://api.example.com/v1/chat/completions', {
      method: 'POST',
      body
    })

    expect(baseFetch).toHaveBeenCalledTimes(1)
    expect(baseFetch.mock.calls[0][1].body).toBe(body)
    expect(result).toBe(original)
    expect(await result.json()).toEqual({ error: { message } })
  })

  it('retries a streaming response error that relays a reasoning rejection', async () => {
    const baseFetch = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(400, { error: { message: `Error streaming response: ${effortJson}` } }))
      .mockResolvedValueOnce(jsonResponse(200, {}))
    const body = { model: 'gpt-4o', stream: true }

    const result = await withReasoningParamFallback(baseFetch)('https://api.example.com/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ ...body, reasoning_effort: 'medium' })
    })

    expect(baseFetch).toHaveBeenCalledTimes(2)
    expect(JSON.parse(baseFetch.mock.calls[1][1].body)).toEqual(body)
    expect(result.status).toBe(200)
  })

  it.each([`Invalid value for 'input': ${effortJson}`, `Invalid input: ${effortJson}`])(
    'preserves a Responses API input error in %s',
    async (message) => {
      const original = jsonResponse(400, { error: { message } })
      const baseFetch = vi.fn().mockResolvedValue(original)
      const result = await withReasoningParamFallback(baseFetch)('https://api.example.com/v1/responses', {
        method: 'POST',
        body: JSON.stringify({ model: 'gpt-4o', input: 'bad', reasoning: { effort: 'high' } })
      })

      expect(baseFetch).toHaveBeenCalledTimes(1)
      expect(result).toBe(original)
      expect(await result.json()).toEqual({ error: { message } })
    }
  )

  it.each([
    JSON.stringify({ error: { message: providerMessage, type: 'api_error', code: 'provider_response_error' } }),
    relay(`${JSON.stringify({ error: upstream })} (request id: 202612160001)`),
    relay(
      `litellm.BadRequestError: OpenAIException - ${JSON.stringify({ error: { ...upstream, param: null, code: null } })}`
    ),
    relay(`Invalid result: ${upstreamJson}`),
    relay(`Invalid model response: ${effortJson}`),
    relay(`Unsupported parameter for this model: ${effortJson}`),
    relay(`Invalid value for parameter 'reasoning_effort': ${effortJson}`),
    providerMessage
  ])('retries a relayed responses API rejection in %s', async (text) => {
    const ok = jsonResponse(200, {})
    const baseFetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(text, { status: 400 }))
      .mockResolvedValueOnce(ok)
    const result = await withReasoningParamFallback(baseFetch)('https://api.example.com/v1/responses', {
      method: 'POST',
      body: JSON.stringify({ model: 'gpt-4o', input: [], reasoning: { effort: 'high' } })
    })

    expect(baseFetch).toHaveBeenCalledTimes(2)
    expect(JSON.parse(baseFetch.mock.calls[1][1].body)).toEqual({ model: 'gpt-4o', input: [] })
    expect(result).toBe(ok)
  })

  it.each([
    "Invalid value for parameter: 'reasoning_effort' is not supported",
    "Request parameter is not supported: 'reasoning_effort' is invalid",
    relay(`Invalid value for parameter: ${effortJson}`),
    relay(`Unrecognized parameter supplied: ${effortJson}`),
    relay(`Unknown parameter named: ${effortJson}`),
    relay(`Request parameter is not supported: ${effortJson}`),
    relay(`This parameter is not supported: ${effortJson}`),
    relay(`Unsupported parameter by this endpoint: ${effortJson}`),
    relay(effortJson),
    relay(`Invalid input: ${effortJson}`),
    relay(`HTTP 400 Invalid Request: ${effortJson}`),
    relay(`400 Invalid Request: ${effortJson}`),
    relay(`OpenAI Invalid Request: ${effortJson}`),
    relay(`Upstream returned invalid response: ${effortJson}`),
    relay(`An invalid request: ${effortJson}`),
    relay(`Upstream: ${relay(upstream.message)} ${effortJson}`),
    relay(`Request {"status":"400 invalid"} failed: ${effortJson}`),
    relay(`Request {"note":"Invalid response_format"} failed: ${effortJson}`),
    relay(relay('The "reasoning_effort" parameter is not supported')),
    relay('Invalid request: {"error":{"param":"reasoning_effort"}}'),
    relay(`Upstream error (400): ${JSON.stringify({ detail: [effortError] })}`),
    relay(`Proxy: ${relay(`Provider's response (400): ${effortJson}`)}`),
    JSON.stringify({ error: `400 Bad Request: ${effortJson}` }),
    relay(`[ERROR] Request {"model":"gpt-4o"} failed: ${JSON.stringify([{ message: invalid, note: '}]' }])}`),
    JSON.stringify({ detail: [effortError] }),
    JSON.stringify({ detail: [effortError] }, null, 2),
    JSON.stringify({ detail: [{ ...effortError, msg: echoed }] }),
    JSON.stringify({
      detail: [
        { loc: ['body', 'reasoning', 'effort'], msg: 'reasoning.effort value "high" is not supported', input: 'high' }
      ]
    }),
    JSON.stringify({ errors: [{ message: "The 'reasoning_effort' parameter is not supported." }] }),
    JSON.stringify({ error: [effortError, { msg: 'Unsupported reasoning' }] }),
    JSON.stringify({ msg: invalid, code: 400 }),
    JSON.stringify({ error: { msg: invalid } }),
    JSON.stringify(invalid),
    invalid
  ])('retries once for a reasoning diagnostic in %s', async (text) => {
    const ok = jsonResponse(200, {})
    const baseFetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(text, { status: 400 }))
      .mockResolvedValueOnce(ok)
    const result = await withReasoningParamFallback(baseFetch)('https://api.example.com/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'gpt-6-luna', reasoning_effort: 'medium' })
    })

    expect(baseFetch).toHaveBeenCalledTimes(2)
    expect(JSON.parse(baseFetch.mock.calls[1][1].body)).toEqual({ model: 'gpt-6-luna' })
    expect(result).toBe(ok)
  })

  it.each([
    relay(JSON.stringify({ error: { param: 'response_format', message: invalid } })),
    relay(relay(formatError.msg)),
    relay(JSON.stringify({ detail: [{ input: echoed, msg: 'Input should be a valid dictionary' }] })),
    relay(relay('The model "reasoning" is not supported')),
    relay(`Invalid value for 'response_format': ${JSON.stringify(effortJson)}`),
    relay(`Invalid value for 'response_format': '${effortJson}'`),
    relay(`Gateway echoed '${effortJson}'`),
    relay(`Unsupported response_format field: ${effortJson}`),
    relay(`Unknown 'top_p' parameter: ${effortJson}`),
    relay(`Upstream: ${effortJson}; invalid response_format parameter`),
    `${invalid}; invalid response_format parameter`,
    relay(`Invalid value for 'reasoning_effort-v2': ${effortJson}`),
    relay(`Unsupported parameter 'reasoning_effort-v2': ${effortJson}`),
    relay(`Invalid value for 'reasoning/effort': ${effortJson}`),
    relay(`Invalid value for 'reasoning[bad]': ${effortJson}`),
    relay(`Invalid value 123 for 'response_format': ${effortJson}`),
    relay(`Upstream: ${effortJson}; invalid response_format`),
    relay(`Upstream errors: ${effortJson}; additionally, the response_format parameter is invalid`),
    relay(`Upstream: ${effortJson}; invalid response_format.type`),
    relay(`Invalid value for 'response_format': "${upstreamJson}"`),
    relay(`Gateway echoed "${upstreamJson}"`),
    relay(`Upstream error: "${upstreamJson}"`),
    relay(`Gateway echoed '${relay("The 'reasoning_effort' field is not supported")}'`),
    relay(`Invalid value for parameter 'response_format': ${effortJson}`),
    `${invalid}; invalid response_format`,
    `${invalid}; ${relay('Invalid response_format')}`,
    relay(`Invalid value for 'response_format': ${effortJson}`),
    relay(`response_format invalid: ${effortJson}`),
    relay(`HTTP 400 Invalid value for 'response_format': ${effortJson}`),
    relay(`Invalid response_format: {"type":"json"} ${effortJson}`),
    relay(`Invalid response_format: ${JSON.stringify({ type: 'invalid', message: echoed })}`),
    relay(`Unsupported parameter 'top_p': ${effortJson}`),
    relay(`The 'response_format' field is invalid: ${effortJson}`),
    JSON.stringify({ error: { param: 'response_format', message: effortJson } }),
    relay(`The model "reasoning" is not supported: ${effortJson}`),
    relay(`Upstream: ${effortJson} ${relay('Invalid response_format')}`),
    relay(`Upstream: ${JSON.stringify([effortError, formatError])}`),
    relay(`Request: ${JSON.stringify({ response_format: JSON.parse(effortJson) })}`),
    JSON.stringify({ detail: [formatError] }),
    JSON.stringify({ detail: [{ ...formatError, msg: invalid }] }),
    JSON.stringify({ detail: [formatError, effortError] }),
    JSON.stringify({ detail: [{ loc: ['body', 'model'], msg: 'The model "reasoning_effort" is not supported' }] }),
    JSON.stringify({ detail: [{ ...effortError, msg: 'Extra inputs are not permitted' }] }),
    JSON.stringify({ detail: [{ loc: ['query', 'reasoning_effort'], msg: invalid }] }),
    JSON.stringify({ detail: [{ input: echoed, msg: 'Input should be a valid dictionary' }] }),
    JSON.stringify(formatError.msg),
    formatError.msg
  ])('preserves a 400 without an unambiguous reasoning rejection in %s', async (text) => {
    const original = new Response(text, { status: 400 })
    const baseFetch = vi.fn().mockResolvedValue(original)
    const body = JSON.stringify({ reasoning_effort: 'medium', response_format: echoed })
    const result = await withReasoningParamFallback(baseFetch)('https://api.example.com/v1/chat/completions', {
      method: 'POST',
      body
    })

    expect(baseFetch).toHaveBeenCalledTimes(1)
    expect(baseFetch.mock.calls[0][1].body).toBe(body)
    expect(result).toBe(original)
    expect(await result.text()).toBe(text)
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
    { message: "This endpoint's 'reasoning_effort' field is not supported." },
    { message: "'reasoning_effort' does not support 'very high'" },
    { message: 'reasoning.effort value "very high" is not supported' },
    { message: 'Unclosed “prefix: The “reasoning_effort” field is not supported.' },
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
})
