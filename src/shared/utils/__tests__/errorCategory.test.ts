import { describe, expect, it } from 'vitest'

import {
  classifyErrorCategory,
  extractGateway500ChromiumResourceError,
  extractHttpStatus,
  extractProviderRequestStatus,
  isChromiumResourceErrorCode,
  isDashScopeModerationError,
  isIncompleteMaxOutputTokensError,
  isMcpErrorMessage,
  isProxyErrorMessage,
  isQuotaErrorMessage,
  isToolSchemaRejectionMessage,
  parseInsufficientCreditMaxTokens
} from '../errorCategory'

describe('Work incomplete output limits', () => {
  const message = 'Incomplete response returned, reason: max_output_tokens'

  it.each([
    message,
    ' Error: INCOMPLETE RESPONSE RETURNED (reason=max_output_tokens). ',
    'Response incomplete: max_output_tokens',
    'Response incomplete (reason: max_output_tokens)',
    'Response incomplete, reason: max_output_tokens',
    'incomplete: max_output_tokens'
  ])('recognizes %s', (text) => {
    expect(isIncompleteMaxOutputTokensError({ message: text, providerErrorCategory: 'unknown' })).toBe(true)
  })

  it.each([
    'Incomplete response returned, reason: content_filter',
    "Field 'max_output_tokens' must be at most 4096",
    '402: This request requires more credits, or fewer max_tokens',
    'net::ERR_INCOMPLETE_CHUNKED_ENCODING',
    'HTTP 400: ' + message,
    'Parameter incomplete: max_output_tokens',
    message + ' must be at most 4096'
  ])('rejects %s', (text) => {
    expect(isIncompleteMaxOutputTokensError({ message: text })).toBe(false)
  })

  it.each([
    { status: 400 },
    { status: '401' },
    { statusCode: 403 },
    { statusCode: '429' },
    { statusCode: 500 },
    { providerErrorCategory: 'auth' },
    { providerErrorCategory: 'network' },
    { providerErrorCategory: 'quota' },
    { providerErrorCategory: 'content' },
    { providerErrorCategory: 'bad_request' }
  ])('respects structured failures %j', (fields) => {
    expect(isIncompleteMaxOutputTokensError({ message, ...fields })).toBe(false)
  })
})

describe('classifyErrorCategory unusable API responses', () => {
  const text =
    'API Error: API returned an empty or malformed response (HTTP 200) — check for a proxy or gateway intercepting the request'

  it.each([undefined, 200])('identifies an invalid response with status %s', (status) => {
    expect(classifyErrorCategory({ text, status })).toBe('parse')
  })

  it.each([
    [401, 'auth'],
    [429, 'rate_limit'],
    [502, 'server']
  ] as const)('preserves structured status %s over the response wording', (status, category) => {
    expect(classifyErrorCategory({ text, status })).toBe(category)
  })

  it('does not infer a response failure from an invalid request', () => {
    expect(classifyErrorCategory({ text: 'API received an empty or malformed request', status: 400 })).toBe(
      'bad_request'
    )
  })
})

describe('classifyErrorCategory Chinese model-not-found failures (#31126)', () => {
  const text = '模型不存在: kimi-k3.1-pro-cloud，请调用 /v1/models 查看可用模型'

  it.each([text, '400: ' + JSON.stringify({ error: { message: text, type: 'invalid_request_error', code: null } })])(
    'recognizes the provider model rejection: %s',
    (message) => {
      expect(classifyErrorCategory({ text: message, status: 400 })).toBe('model')
      expect(classifyErrorCategory({ text: message })).toBe('model')
    }
  )

  it.each([
    [401, text, 'auth'],
    [503, text, 'server'],
    [400, '模型参数不存在: temperature', 'bad_request'],
    [400, '文件不存在，请检查模型配置', 'bad_request'],
    [400, '模型存在，但请求参数无效', 'bad_request']
  ] as const)('preserves the diagnosis for HTTP %s: %s', (status, message, category) => {
    expect(classifyErrorCategory({ text: message, status })).toBe(category)
  })
})

describe('classifyErrorCategory Chinese quota failures (#23588)', () => {
  it.each([
    'Failed to authenticate. API Error: 403 用户额度不足, 剩余额度: ＄0.000000',
    '403 {"error":{"type":"new_api_error","message":"用户额度不足, 剩余额度: ＄0.000000"}}',
    'API Error: 403 预扣费额度失败'
  ])('diagnoses reported HTTP 403 exhaustion as quota: %s', (text) => {
    expect(classifyErrorCategory({ status: 403, text })).toBe('quota')
  })

  it.each(['额度不足', '预扣费额度失败'])('recognizes %s independently of status', (text) => {
    for (const status of [200, 400, 403, 429, undefined]) {
      expect(classifyErrorCategory({ status, text })).toBe('quota')
    }
  })

  it.each([
    '额度不足是另一种错误；本次仅为请求频率过高',
    '额度不足是另一种错误；rate_limit',
    '余额不足是另一种错误；请求过于频繁'
  ])('keeps an explicit rate-limit statement ahead of a Chinese quota mention: %s', (text) => {
    expect(classifyErrorCategory({ status: 429, text })).toBe('rate_limit')
    expect(isQuotaErrorMessage(text)).toBe(false)
  })

  it('recognizes insufficient quota even when the remaining balance is positive', () => {
    expect(classifyErrorCategory({ status: 403, text: '用户额度不足, 剩余额度: ＄12.340000' })).toBe('quota')
  })

  it.each([
    [403, 'permission'],
    [400, 'bad_request'],
    [undefined, 'unknown']
  ] as const)('does not treat sufficient balance at %s as exhaustion', (status, category) => {
    expect(classifyErrorCategory({ status, text: '余额充足' })).toBe(category)
  })

  it.each(['剩余额度: ＄0.000000', '剩余额度: ＄12.340000'])(
    'does not infer exhaustion from a remaining-balance label: %s',
    (text) => {
      expect(classifyErrorCategory({ status: 403, text })).toBe('permission')
      expect(classifyErrorCategory({ text })).toBe('unknown')
    }
  )

  it.each(['无权访问此资源，请联系管理员开通访问权限', '无权查询余额', '额度查询接口无访问权限'])(
    'keeps Chinese access refusals in permission: %s',
    (text) => {
      expect(classifyErrorCategory({ status: 403, text })).toBe('permission')
    }
  )

  it.each([
    [401, 'auth'],
    [404, 'model'],
    [503, 'server']
  ] as const)('keeps HTTP %i ahead of Chinese exhaustion', (status, category) => {
    expect(classifyErrorCategory({ status, text: '用户额度不足' })).toBe(category)
  })

  it.each([
    ['unsupported_country unauthorized 用户额度不足', 403, 'region'],
    ['authentication failed 用户额度不足', 403, 'auth'],
    ['model_not_found 用户额度不足', 403, 'model'],
    ['unauthorized client 用户额度不足', 401, 'permission'],
    ['unauthorized client 用户额度不足 invalid_api_key', 401, 'auth']
  ] as const)('keeps higher-priority signals in %s ahead of exhaustion', (text, status, category) => {
    expect(classifyErrorCategory({ status, text })).toBe(category)
  })

  it('keeps a safety finish reason ahead of HTTP 503 and Chinese exhaustion', () => {
    expect(classifyErrorCategory({ status: 503, finishReason: 'safety', text: '用户额度不足' })).toBe('content')
  })
})

describe('classifyErrorCategory HTTP 400', () => {
  it('identifies a provider request failure without guessing its cause', () => {
    expect(classifyErrorCategory({ status: 400, text: 'API Error: 400 Provider returned error' })).toBe('bad_request')
  })

  it('classifies an upstream invalid JSON response as a response parse error', () => {
    expect(
      classifyErrorCategory({
        status: 400,
        text: 'Invalid JSON response: Invalid JSON payload received from upstream model server'
      })
    ).toBe('parse')
  })

  it.each([
    ['insufficient balance', 'quota'],
    ['content_filter triggered', 'content'],
    ['prompt is too long', 'context_length'],
    ['Input exceeds the context limit (1048568 tokens)', 'context_length']
  ] as const)('preserves the specific diagnosis for %s', (text, category) => {
    expect(classifyErrorCategory({ status: 400, text })).toBe(category)
  })

  it.each([
    'Invalid context window parameter',
    'The maximum context length parameter is invalid',
    'Input is too long for field name'
  ])('does not classify a context configuration error as overflow: %s', (text) => {
    expect(classifyErrorCategory({ status: 400, text })).toBe('bad_request')
  })

  it.each([
    'model_context_window_exceeded',
    "This model's maximum context length is 1048576 tokens",
    "This model's maximum context length is 1,048,576 tokens",
    'The context window was exceeded',
    'input token count exceeds the maximum',
    "The input is longer than the model's context length",
    'Input length 17063468 exceeds the maximum length 1048566'
  ])('recognizes explicit context overflow: %s', (text) => {
    expect(classifyErrorCategory({ status: 400, text })).toBe('context_length')
  })

  // An upstream that rejects the REQUEST body ("Failed to parse request body" — #22164)
  // must not be reported as a bad AI response: that sends users off switching models for
  // a request-side failure, and hides the provider-settings recovery action.
  it.each([
    'Failed to parse request body',
    'API Error: 400 {"error":{"message":"Failed to parse request body"}}',
    'We could not parse the JSON body of your request.',
    'request failed to parse'
  ])('classifies a request-body rejection as a request failure: %s', (text) => {
    expect(classifyErrorCategory({ status: 400, text })).toBe('bad_request')
  })

  // #24238: the provider's validation error type identifies a rejected request when no
  // structured status came with it.
  it('classifies a status-less invalid_request_error as a request failure', () => {
    const text =
      '400 {"message":"Unexpected role \\"tool\\". Allowed roles are \\"user\\", \\"assistant\\" or \\"system\\"","type":"invalid_request_error","code":"bad_request"}'

    expect(classifyErrorCategory({ text })).toBe('bad_request')
  })

  // #25617: the stream path rebuilds the provider error from chunk text, dropping the structured
  // status; an explicit HTTP-400 marker in that text must still read as a request failure, not a
  // stream interruption.
  it('recovers a leading 400 marker from status-less chunk text', () => {
    expect(
      classifyErrorCategory({ text: '400: At most 3 image(s) may be provided in one prompt. (parameter=image)' })
    ).toBe('bad_request')
  })

  it('recovers an HTTP-syntax 400 marker from status-less text', () => {
    expect(classifyErrorCategory({ text: 'HTTP 400 invalid image count' })).toBe('bad_request')
  })

  it('prefers a structured status over a text marker', () => {
    expect(classifyErrorCategory({ text: '400: rejected', status: 429 })).toBe('rate_limit')
  })

  it('leaves status-less text without an HTTP marker as unknown', () => {
    expect(classifyErrorCategory({ text: 'At most 3 image(s) may be provided in one prompt.' })).toBe('unknown')
  })

  it.each([
    ['prompt is too long', 'context_length'],
    ['Overloaded', 'server'],
    ['rate_limit exceeded', 'rate_limit'],
    ['Request timed out', 'network'],
    ['invalid_api_key', 'auth'],
    ['model_not_found', 'model']
  ] as const)('keeps the specific diagnosis for a status-less invalid_request_error: %s', (message, category) => {
    expect(classifyErrorCategory({ text: `{"type":"invalid_request_error","message":"${message}"}` })).toBe(category)
  })

  it('leaves a structured non-400 status with an invalid_request_error body unclassified', () => {
    expect(classifyErrorCategory({ status: 409, text: '{"type":"invalid_request_error","message":"Conflict"}' })).toBe(
      'unknown'
    )
  })
})

describe('classifyErrorCategory model deprecation', () => {
  it.each([
    'top_p is deprecated for this model.',
    '`top_p` is deprecated for this model.',
    'temperature is deprecated for this model',
    'top_k is deprecated for this model.',
    'Warning: parameter max_tokens is deprecated, use max_completion_tokens',
    'The model supports top_p; temperature is deprecated for this request.'
  ])('keeps parameter deprecation out of retired models: %s', (text) => {
    expect(classifyErrorCategory({ status: 400, text })).toBe('bad_request')
    expect(classifyErrorCategory({ text })).toBe('unknown')
  })

  it.each([
    'This model has been deprecated, please upgrade',
    'this model is deprecated',
    "The model 'claude-3-opus-20240229' has been deprecated",
    'The model "claude-3-opus-20240229" has been deprecated',
    'The model `gpt-4-0314` has been deprecated',
    'The model gpt-4-0314 has been deprecated',
    'The model gpt-3.5-turbo-0301 has been deprecated',
    'The model ft:gpt-3.5-turbo:org:name:id has been deprecated',
    'The model provider/model-v1 has been deprecated',
    'The model @cf/meta/llama-3.1-8b-instruct has been deprecated',
    'The model gpt-4-0314 was deprecated',
    'The model gpt-4-0314 will be deprecated',
    'model has been retired',
    'model is retired',
    'model has been sunset',
    'decommission'
  ])('preserves model retirement classification: %s', (text) => {
    expect(classifyErrorCategory({ status: 400, text })).toBe('deprecated')
    expect(classifyErrorCategory({ text })).toBe('deprecated')
  })

  it('keeps HTTP 503 ahead of model retirement', () => {
    expect(classifyErrorCategory({ status: 503, text: 'This model has been deprecated, please upgrade' })).toBe(
      'server'
    )
  })

  it('keeps a safety finish reason ahead of HTTP status and model retirement', () => {
    expect(
      classifyErrorCategory({
        status: 503,
        finishReason: 'safety',
        text: 'This model has been deprecated, please upgrade'
      })
    ).toBe('content')
  })
})

describe('classifyErrorCategory oMLX prefill memory rejection', () => {
  const rejection =
    'API Error: 400 oMLX prefill memory guard rejected this prompt: Prefill would require ~31.59 GB peak ' +
    '(current 26.34 GB + KV+SDPA 5.25 GB) but the prefill limit is 30.56 GB ' +
    '(dynamic ceiling 33.22 GB - safety margin 2.66 GB)'

  it.each([400, undefined])('recognizes the prefill rejection with status %s', (status) => {
    expect(classifyErrorCategory({ text: rejection, status })).toBe('prefill_memory')
  })

  it.each([
    'The model declined the request\ninvalid_request_error\nprefill_memory_exceeded',
    '400: {"error":{"message":"The model declined the request","omlx_code":"prefill_memory_exceeded"}}'
  ])('recognizes the provider code in normalized or serialized errors: %s', (text) => {
    expect(classifyErrorCategory({ text, status: 400 })).toBe('prefill_memory')
  })

  it('preserves structured server failure status', () => {
    expect(classifyErrorCategory({ text: rejection, status: 503 })).toBe('server')
  })

  it('keeps a validation error that mentions the code in prose', () => {
    expect(classifyErrorCategory({ text: 'Unknown field prefill_memory_exceeded in the request', status: 400 })).toBe(
      'bad_request'
    )
  })

  it('preserves a structured content-filter signal', () => {
    expect(classifyErrorCategory({ text: rejection, status: 400, finishReason: 'content-filter' })).toBe('content')
  })
})

describe('DashScope moderation wording', () => {
  const sentence = 'Input text data may contain inappropriate content.'
  const code = 'data_inspection_failed'
  const body = JSON.stringify({
    error: { code, param: null, message: sentence, type: code },
    id: 'chatcmpl-<redacted>'
  })
  const frame = `data: ${body}`
  const workError = `400: ${JSON.stringify({ message: frame, error: { message: frame, type: 'invalid_request_error', code: 'bad_request' } })}`

  it.each([
    sentence,
    sentence.toUpperCase(),
    body,
    workError,
    `Request declined.\n${code}\nbad_request`,
    JSON.stringify({ error: { type: code, message: 'Request declined.' } }),
    JSON.stringify({ message: JSON.stringify({ code }) }),
    JSON.stringify({ message: JSON.stringify({ type: code }) })
  ])('recognizes the rejection in %s', (text) => {
    expect(classifyErrorCategory({ text, status: 400 })).toBe('content')
  })

  it('recognizes the Work envelope without a structured status', () => {
    expect(classifyErrorCategory({ text: workError })).toBe('content')
  })

  it.each([
    'Invalid parameter: temperature',
    'Unknown field data_inspection_failed',
    'Unknown field data_inspection_failed_flag',
    'Input text data is too long for field name'
  ])('keeps validation errors as bad requests for %s', (text) => {
    expect(classifyErrorCategory({ text, status: 400 })).toBe('bad_request')
  })

  it('preserves server status precedence', () => {
    expect(classifyErrorCategory({ text: workError, status: 503 })).toBe('server')
  })
})

describe('native DashScope moderation errors (#27756)', () => {
  const sentence =
    'Input data may contain inappropriate content. For details, see: https://help.aliyun.com/zh/model-studio/error-code#inappropriate-content'
  const nativeBody = JSON.stringify({ code: 'DataInspectionFailed', message: sentence, request_id: 'redacted' })

  it.each([
    nativeBody,
    sentence,
    JSON.stringify({ code: 'DataInspectionFailed', message: 'Request declined.' }),
    `400: ${JSON.stringify({ message: nativeBody })}`
  ])('diagnoses native moderation without requiring the compatible API wording: %s', (text) => {
    expect(classifyErrorCategory({ status: 400, text })).toBe('content')
  })

  it.each([
    'Unknown field DataInspectionFailed',
    JSON.stringify({
      code: 'InvalidParameter',
      message: 'Invalid parameter: response_format',
      input: 'DataInspectionFailed'
    }),
    JSON.stringify({ code: 'InvalidParameter', message: `Invalid parameter value: "${sentence}"` }),
    JSON.stringify({
      code: 'InvalidParameter',
      message: 'Invalid parameter: response_format\nReceived:\nDataInspectionFailed'
    })
  ])('keeps validation echoes of native moderation as bad requests: %s', (text) => {
    expect(classifyErrorCategory({ status: 400, text })).toBe('bad_request')
  })
})

describe('classifyErrorCategory content-filter rejection wording', () => {
  const report = 'This request was blocked by our content filtering policy. Please revise your message.'
  const safetySettingsRejection =
    "Invalid value for 'safety_settings[0].category': safety_settings are not supported for this model version."

  it.each([
    report,
    'AI_APICallError: This request was blocked by our content filtering policy. Please revise your message. (request id: 202610131228436002837148268d9d6lvrPR1di',
    'This request was blocked by the content filtering policy.',
    'This request was blocked by our content filtering policy.',
    'This request was blocked by content filtering.',
    'This request was blocked by our content filter.',
    'This request was blocked by the content filter policy.',
    'This request was blocked by content filter.',
    'THIS REQUEST WAS BLOCKED BY OUR CONTENT FILTERING POLICY. PLEASE REVISE YOUR MESSAGE.',
    'AI_APICallError: This request was blocked by our content filtering policy. Please revise your message.\n(request id: 202610131228436002837148268d9d6lvrPR1di'
  ])('diagnoses a rejected request: %s', (text) => {
    expect(classifyErrorCategory({ text })).toBe('content')
    expect(classifyErrorCategory({ text, status: 400 })).toBe('content')
  })

  const sensenovaSecurityRejection = 'Inappropriate input/output rejected for security reasons'
  const sensenovaRecordedPayload = `HTTP 400 {"error":{"message":"${sensenovaSecurityRejection}","type":"invalid_request_error","code":"18"}}`
  const sensenovaInvalidParameterPayload =
    'HTTP 400 {"error":{"message":"Invalid parameter","type":"invalid_request_error","code":"18"}}'

  it.each([
    sensenovaSecurityRejection,
    'INAPPROPRIATE INPUT/OUTPUT REJECTED FOR SECURITY REASONS',
    sensenovaRecordedPayload
  ])('diagnoses SenseNova security rejection wording: %s', (text) => {
    expect(classifyErrorCategory({ text })).toBe('content')
    expect(classifyErrorCategory({ text, status: 400 })).toBe('content')
  })

  it('does not infer content from SenseNova invalid-parameter payload with code 18', () => {
    const statuslessJson = '{"error":{"message":"Invalid parameter","type":"invalid_request_error","code":"18"}}'
    expect(classifyErrorCategory({ text: sensenovaInvalidParameterPayload })).toBe('bad_request')
    expect(classifyErrorCategory({ text: sensenovaInvalidParameterPayload, status: 400 })).toBe('bad_request')
    expect(classifyErrorCategory({ text: statuslessJson })).toBe('bad_request')
  })

  it('does not infer content from a shortened security rejection phrase', () => {
    expect(classifyErrorCategory({ text: 'rejected for security reasons', status: 400 })).toBe('bad_request')
  })

  it.each([
    ['content filtering service timeout', 'network'],
    ['MCP server content filter failed to initialize', 'mcp'],
    ['OCR content filtering engine not initialized', 'ocr'],
    ['Failed to parse content filtering configuration', 'parse'],
    ['Failed to parse JSON field "blocked due to safety_settings"', 'parse'],
    ['Unexpected token in "blocked due to safety_settings"', 'parse'],
    ['MCP server blocked by our policy: executable is outside allowed workspace', 'mcp'],
    ['content moderation service timeout', 'network']
  ] as const)('preserves the diagnosis for %s', (text, category) => {
    expect(classifyErrorCategory({ text })).toBe(category)
    expect(classifyErrorCategory({ text, status: 400 })).toBe(category)
  })

  it.each([
    'Unknown parameter: content filtering',
    'Parameter flagged by schema validator',
    'Invalid input: temperature must be positive',
    'This request was unblocked by our content filtering policy.',
    'This request was blocked by our content filterable rule.',
    'This request was blocked by a content filter.',
    'This request was blocked due to content filtering.',
    'This request was blocked\nby our content filtering policy.',
    safetySettingsRejection,
    "Invalid value for 'safety_settings[0].category': safety_settings are not supported",
    'Invalid value for safety_settings[0].category',
    "Invalid value for 'safety_settings[0].category'",
    'safety_settings.category is not supported',
    'Request was blocked due to safety_settings[0].category being invalid',
    'Response was blocked due to safety_settings[0].category being invalid',
    'Request was blocked due to safety_settings.category being invalid',
    'Request was blocked due to safety_settings being invalid',
    '{"error":{"message":"Request was blocked due to safety_settings being invalid"}}',
    'Request was blocked due to safety settings being invalid',
    'Response was blocked due to safety_settings being invalid',
    'Invalid value for safety settings[0].category',
    'Request was blocked due to safety settings.category being invalid',
    'Request was blocked due to safety_settings [0].category being invalid',
    'Request was blocked due to safety_settings .category being invalid',
    'unknown field "blocked due to safety_settings"',
    "Invalid value for 'blocked due to safety_settings'",
    '{"blocked due to safety_settings": true}',
    'Invalid JSON payload received. Unknown name "blocked due to safety_settings" at \'request\': Cannot find field.',
    'Unknown field "safetySettings" in request',
    'Unknown field "safety_setting"',
    'Unknown field "safetySetting"',
    'Invalid JSON payload received. Unknown name "safetySettings" at \'generation_config\'',
    'Invalid JSON payload received. Unknown name "safetySettings" at \'generation_config\': Cannot find field.',
    'Invalid JSON payload received. Invalid value at \'safety_settings[4].category\' (type.googleapis.com/google.ai.generativelanguage.v1beta.HarmCategory), "HARM_CATEGORY_CIVIC_INTEGRITY"'
  ])('does not infer content rejection from %s', (text) => {
    expect(classifyErrorCategory({ text })).toBe('unknown')
    expect(classifyErrorCategory({ text, status: 400 })).toBe('bad_request')
  })

  it.each([
    'content_filter triggered',
    'safety',
    'blocked by safety',
    'Your request was rejected as a result of our safety system',
    'Candidate was blocked due to SAFETY',
    'Response was blocked due to safety settings',
    'Response was blocked due to safety_settings',
    'Request was blocked due to safety_settings',
    'Response was blocked due to safety_settings: high risk content',
    'Response was blocked due to safety_settings (request id: req-26778)',
    'Response was blocked due to safety settings (request id: req-26778)',
    'Response was blocked due to safety_settings (request id: 202610131228436002837148268d9d6lvrPR1di',
    'Response was blocked due to safety_settings.',
    'Response was blocked due to safety_settings. (request id: req-26778)',
    'Response was blocked due to safety_settings\n(request id: req-26778)',
    '{"error":{"message":"Response was blocked due to safety_settings"}}',
    'Response was blocked due to safety_settings\n\nBad Request\n\n',
    'safety_filter',
    'content_safety',
    'safety_settings[0]: candidate blocked due to SAFETY'
  ])('preserves the existing content signal %s', (text) => {
    expect(classifyErrorCategory({ text })).toBe('content')
    expect(classifyErrorCategory({ text, status: 400 })).toBe('content')
  })

  it('preserves a SAFETY finish reason when the diagnostic names safety_settings', () => {
    expect(classifyErrorCategory({ text: safetySettingsRejection, status: 400, finishReason: 'SAFETY' })).toBe(
      'content'
    )
  })

  it.each(['content-filter', 'content_filter', 'SAFETY', 'RECITATION'])(
    'preserves structured finish reason %s even over HTTP 503',
    (finishReason) => {
      expect(classifyErrorCategory({ finishReason })).toBe('content')
      expect(classifyErrorCategory({ finishReason, status: 503 })).toBe('content')
    }
  )

  it.each([
    [403, '', 'permission'],
    [503, '', 'server'],
    [400, 'unauthorized ', 'auth'],
    [400, 'unsupported_country ', 'region'],
    [400, 'model_not_found ', 'model'],
    [400, 'insufficient balance ', 'quota'],
    [400, 'rate_limit ', 'rate_limit'],
    [400, 'context_length_exceeded ', 'context_length'],
    [400, 'payload too large ', 'payload'],
    [400, 'unauthorized client ', 'permission']
  ] as const)('preserves HTTP %i and %s precedence', (status, prefix, category) => {
    expect(classifyErrorCategory({ text: prefix + report, status })).toBe(category)
  })
})

// Transport failures from #19926 must reach a recovery category (network /
// stream / proxy) instead of falling through to 'unknown', which hides the
// settings recovery action and triggers a needless AI diagnosis call.
describe('classifyErrorCategory transport failures', () => {
  it('maps DNS resolution failure to network', () => {
    expect(classifyErrorCategory({ text: 'net::ERR_NAME_NOT_RESOLVED' })).toBe('network')
    expect(classifyErrorCategory({ text: 'net::ERR_NAME_RESOLUTION_FAILED' })).toBe('network')
    expect(classifyErrorCategory({ text: 'request to https://api.example.com failed: getaddrinfo ENOTFOUND' })).toBe(
      'network'
    )
  })

  it('maps offline and unreachable signals to network', () => {
    expect(classifyErrorCategory({ text: 'net::ERR_INTERNET_DISCONNECTED' })).toBe('network')
    expect(classifyErrorCategory({ text: 'net::ERR_NETWORK_CHANGED' })).toBe('network')
    expect(classifyErrorCategory({ text: 'net::ERR_ADDRESS_UNREACHABLE' })).toBe('network')
    expect(classifyErrorCategory({ text: 'connect ENETUNREACH 93.184.216.34:443' })).toBe('network')
    expect(classifyErrorCategory({ text: 'connect EHOSTUNREACH 93.184.216.34:443' })).toBe('network')
    expect(classifyErrorCategory({ text: 'getaddrinfo EAI_AGAIN api.example.com' })).toBe('network')
  })

  it('maps refused connections to network', () => {
    expect(classifyErrorCategory({ text: 'net::ERR_CONNECTION_REFUSED' })).toBe('network')
    expect(classifyErrorCategory({ text: 'connect ECONNREFUSED 127.0.0.1:11434' })).toBe('network')
  })

  it('maps timeout failures to network', () => {
    expect(classifyErrorCategory({ text: 'net::ERR_CONNECTION_TIMED_OUT' })).toBe('network')
    expect(classifyErrorCategory({ text: 'net::ERR_TIMED_OUT' })).toBe('network')
    expect(classifyErrorCategory({ text: 'connect ETIMEDOUT 93.184.216.34:443' })).toBe('network')
  })

  it('maps aborted connections to network, not stream', () => {
    expect(classifyErrorCategory({ text: 'net::ERR_CONNECTION_ABORTED' })).toBe('network')
  })

  it('maps connection reset to stream', () => {
    expect(classifyErrorCategory({ text: 'net::ERR_CONNECTION_RESET' })).toBe('stream')
    expect(classifyErrorCategory({ text: 'read ECONNRESET' })).toBe('stream')
  })

  it('maps closed connections to stream', () => {
    expect(classifyErrorCategory({ text: 'net::ERR_CONNECTION_CLOSED' })).toBe('stream')
  })

  it('maps proxy tunnel failure to proxy', () => {
    expect(classifyErrorCategory({ text: 'net::ERR_TUNNEL_CONNECTION_FAILED' })).toBe('proxy')
    expect(isProxyErrorMessage('net::ERR_TUNNEL_CONNECTION_FAILED')).toBe(true)
  })

  it('keeps proxy failures out of the network branch', () => {
    expect(classifyErrorCategory({ text: 'net::ERR_PROXY_CONNECTION_FAILED' })).toBe('proxy')
  })

  // Provider requests go through Electron net.fetch, which wraps a rejected certificate in
  // `Cannot connect to API: net::ERR_CERT_*` — the cert code, not a `certificate` word, is
  // the only signal, and it must beat the generic network branch that matches the wrapper.
  it('maps Chromium certificate failures to proxy', () => {
    expect(classifyErrorCategory({ text: 'Cannot connect to API: net::ERR_CERT_AUTHORITY_INVALID' })).toBe('proxy')
    expect(classifyErrorCategory({ text: 'net::ERR_CERT_COMMON_NAME_INVALID' })).toBe('proxy')
    expect(classifyErrorCategory({ text: 'net::ERR_CERT_DATE_INVALID' })).toBe('proxy')
    expect(classifyErrorCategory({ text: 'net::ERR_CERT_REVOKED' })).toBe('proxy')
    expect(classifyErrorCategory({ text: 'net::ERR_SSL_PROTOCOL_ERROR' })).toBe('proxy')
  })

  it('maps Node OpenSSL certificate failures to proxy', () => {
    expect(classifyErrorCategory({ text: 'SELF_SIGNED_CERT_IN_CHAIN' })).toBe('proxy')
    expect(classifyErrorCategory({ text: 'unable to verify the first certificate' })).toBe('proxy')
    expect(classifyErrorCategory({ text: 'certificate has expired' })).toBe('proxy')
  })

  it('leaves unrelated failures unclassified', () => {
    expect(classifyErrorCategory({ text: 'Some totally unrelated failure' })).toBe('unknown')
  })
})

describe('classifyErrorCategory server failures', () => {
  it.each([
    ['Upstream model provider is temporarily unavailable. Please try again in a moment.', 'server'],
    ['The requested model is unavailable.', 'model'],
    ['The model "example-35b" is not loaded; currently serving "small".', 'model'],
    ["Model 'small' is not loaded.", 'model'],
    [JSON.stringify({ error: { message: 'The model "example-35b" is not loaded.' } }), 'model'],
    ['404 ' + JSON.stringify({ message: 'Model "example-35b" is not loaded.' }), 'model'],
    [JSON.stringify({ error: { message: 'Unexpected state' }, input: 'Model "small" is not loaded.' }), 'unknown'],
    ['HTTP 503 ' + JSON.stringify({ error: { message: 'Model "small" is not loaded.' } }), 'server'],
    ['The model selection panel is not loaded.', 'unknown'],
    ['model_not_found: upstream model provider is temporarily unavailable', 'model']
  ])('classifies a provider message without an HTTP status: %s', (text, category) => {
    expect(classifyErrorCategory({ text })).toBe(category)
  })

  it.each([500, 502, 503, 504, 522, 524, 529])('maps HTTP %i to server', (status) => {
    expect(classifyErrorCategory({ status })).toBe('server')
  })

  it.each([
    '服务器繁忙，请稍后重试。如果持续出现，请联系客服并提供请求 ID。The server is busy. Please try again later. If this keeps happening, contact support with the request ID.',
    JSON.stringify({ code: 'server_busy', message: 'Please try again later.' })
  ])('maps statusless busy-server wording to server: %s', (text) => {
    expect(classifyErrorCategory({ text })).toBe('server')
  })

  it.each(['unauthorized', 'insufficient_balance', 'too many requests', 'model_not_found'])(
    'maps HTTP 503 with a "%s" message to server',
    (text) => {
      expect(classifyErrorCategory({ status: 503, text })).toBe('server')
    }
  )
})

// Client-refusal gateways reject third-party clients with auth-flavored wording that names the
// CLIENT, not the key ("unauthorized client detected, contact support" — #21376). Filing that
// under auth claims the key is invalid and sends users off regenerating working keys; it is a
// refusal (permission), and explicit key-invalidity signals must still win.
describe('classifyErrorCategory client refusals', () => {
  it('maps "unauthorized client" refusals to permission, not auth', () => {
    expect(
      classifyErrorCategory({
        status: 401,
        text: 'unauthorized client detected, contact support for assistance at https://discord.gg/HgekCyHJqB'
      })
    ).toBe('permission')
  })

  it('keeps explicit key-invalidity signals in auth even alongside client wording', () => {
    expect(classifyErrorCategory({ text: 'unauthorized client: invalid api key' })).toBe('auth')
    expect(classifyErrorCategory({ status: 401, text: 'invalid_api_key for unauthorized client' })).toBe('auth')
  })

  it('maps policy refusals that merely mention the key to permission', () => {
    // The refusal names the client as the policy subject; the key is mentioned but not
    // declared invalid ("this api key does not permit third-party clients" — #21376).
    expect(
      classifyErrorCategory({
        status: 401,
        text: 'unauthorized client detected; this api key does not permit third-party clients'
      })
    ).toBe('permission')
  })

  it('keeps plain unauthorized responses in auth', () => {
    expect(classifyErrorCategory({ status: 401, text: 'Unauthorized' })).toBe('auth')
    expect(classifyErrorCategory({ text: 'authentication required' })).toBe('auth')
  })
})

// Protocol failures need the existing parse diagnosis without swallowing request or transport failures.
describe('classifyErrorCategory provider response protocol', () => {
  const phrases = [
    'Failed to process successful response',
    'Invalid JSON response',
    'Invalid input: expected object, received undefined',
    'Type validation failed:',
    "Expected 'function.name' to be a string.",
    "Expected 'id' to be a string.",
    'Response stream ended without a finish reason.'
  ]

  it.each(phrases)('classifies %s as parse case-insensitively', (text) => {
    expect(classifyErrorCategory({ text })).toBe('parse')
    expect(classifyErrorCategory({ text: `Provider: ${text.toUpperCase()} Details` })).toBe('parse')
  })

  it('keeps an invalid JSON response in the parse diagnosis with HTTP 400', () => {
    expect(classifyErrorCategory({ status: 400, text: 'Invalid JSON response' })).toBe('parse')
  })

  // "failed to parse" stays a response-side signal; only when the wording names the REQUEST
  // does it become a request-side failure (#22164).
  it.each([
    'failed to parse response body',
    'Failed to parse the response',
    'failed to parse output',
    'failed to parse the stream',
    'Failed to parse video SSE event'
  ])('classifies a response-side parse failure as parse: %s', (text) => {
    expect(classifyErrorCategory({ text })).toBe('parse')
  })

  it('keeps a request-body parse failure out of the parse diagnosis', () => {
    expect(classifyErrorCategory({ text: 'Failed to parse request body' })).toBe('unknown')
    expect(classifyErrorCategory({ status: 400, text: 'Failed to parse request body' })).toBe('bad_request')
  })

  it('does not infer a protocol failure from a successful status alone', () => {
    expect(classifyErrorCategory({ status: 200, text: 'Something happened' })).toBe('unknown')
  })

  it.each([
    'Invalid input: temperature must be positive',
    'Validation failed for request parameter',
    'Expected a function result',
    'Streaming is not supported for this model'
  ])('does not broaden matching to unrelated text: %s', (text) => {
    expect(classifyErrorCategory({ text })).toBe('unknown')
  })

  it.each([
    [401, 'auth'],
    [429, 'rate_limit'],
    [500, 'server']
  ] as const)('preserves HTTP %i precedence over protocol phrases', (status, category) => {
    for (const text of phrases) expect(classifyErrorCategory({ status, text })).toBe(category)
  })

  it('preserves transport and request classifications', () => {
    expect(classifyErrorCategory({ text: 'ECONNRESET' })).toBe('stream')
    expect(classifyErrorCategory({ text: 'ETIMEDOUT' })).toBe('network')
    expect(classifyErrorCategory({ status: 400, text: 'Invalid input: temperature must be positive' })).toBe(
      'bad_request'
    )
  })
})

describe('classifyErrorCategory embedded runtime connection codes (#22210)', () => {
  it.each([
    'API Error: Unable to connect to API (ConnectionRefused)',
    'Unable to connect to API (ConnectionReset)',
    'Unable to connect to API (ConnectionAborted)',
    'Unable to connect to API (HostUnreachable)',
    'ConnectionRefused',
    'ConnectionReset',
    'ConnectionAborted',
    'HostUnreachable',
    'api error: UNABLE TO CONNECT TO API (CONNECTIONREFUSED)',
    'Connection refused — a firewall or proxy may be blocking it (ConnectionRefused)'
  ])('maps runtime connection code in %s to network', (text) => {
    expect(classifyErrorCategory({ text })).toBe('network')
  })

  it.each([
    'proxy connection failed: ConnectionRefused',
    'SOCKS connection failed: ConnectionRefused',
    'certificate problem: ConnectionRefused',
    'unable_to_verify_leaf_signature ConnectionRefused',
    'SELF_SIGNED_CERT_IN_CHAIN ConnectionRefused',
    'net::ERR_PROXY_CONNECTION_FAILED ConnectionRefused',
    'net::ERR_TUNNEL_CONNECTION_FAILED ConnectionReset'
  ])('keeps proxy evidence ahead of runtime codes: %s', (text) => {
    expect(classifyErrorCategory({ text })).toBe('proxy')
  })

  it.each([
    'ECONNRESET',
    'connection reset',
    'net::ERR_CONNECTION_RESET',
    'ECONNRESET ConnectionReset',
    'stream interrupted: ConnectionReset',
    'stream aborted: ConnectionAborted',
    'net::ERR_CONNECTION_CLOSED'
  ])('preserves stream classification for %s', (text) => {
    expect(classifyErrorCategory({ text })).toBe('stream')
  })

  it.each([
    'ECONNREFUSED',
    'net::ERR_CONNECTION_REFUSED',
    'proxy connection failed: ECONNREFUSED',
    'net::ERR_CONNECTION_ABORTED'
  ])('preserves existing network classification for %s', (text) => {
    expect(classifyErrorCategory({ text })).toBe('network')
  })

  it.each([
    ['MCP connection failed: ConnectionRefused', 'mcp'],
    ['MCP timeout', 'mcp'],
    ['Service unavailable', 'server'],
    ['Response stream ended without a finish reason.', 'parse']
  ] as const)('preserves the specific diagnosis for %s', (text, category) => {
    expect(classifyErrorCategory({ text })).toBe(category)
  })

  it.each([
    ['DeepSeek Harness startup timed out', 'dsh'],
    ['DeepSeek Harness Web UI is unavailable', 'dsh'],
    ['DeepSeek Harness exited before it was ready (code 1, signal null)', 'dsh']
  ] as const)('classifies the DSH runtime failure %s as runtime-local instead of network', (text, category) => {
    expect(classifyErrorCategory({ text })).toBe(category)
  })

  it('keeps a timeout without DSH markers classified as network', () => {
    expect(classifyErrorCategory({ text: 'Request timed out after 10000ms' })).toBe('network')
  })

  it.each([
    [500, 'server'],
    [503, 'server'],
    [401, 'auth']
  ] as const)('keeps HTTP %i ahead of runtime codes', (status, category) => {
    expect(classifyErrorCategory({ status, text: 'ConnectionRefused' })).toBe(category)
  })

  it('keeps a safety finish reason ahead of HTTP status and runtime codes', () => {
    expect(classifyErrorCategory({ status: 503, finishReason: 'safety', text: 'ConnectionRefused' })).toBe('content')
  })

  it('prefers a runtime code over server prose without a structured status', () => {
    expect(classifyErrorCategory({ text: 'Service unavailable: ConnectionRefused' })).toBe('network')
  })

  it('prefers a runtime code over the generic HTTP 400 diagnosis', () => {
    expect(classifyErrorCategory({ status: 400, text: 'Unable to connect to API (ConnectionRefused)' })).toBe('network')
  })

  it.each([
    'Unable to connect to API',
    'Connection refused — a firewall or proxy may be blocking it',
    'The provider explains how to open a connection.',
    'The guide discusses connection refused errors.',
    'Streaming is not supported for this model',
    'Some totally unrelated failure'
  ])('leaves prose without a runtime code unclassified: %s', (text) => {
    expect(classifyErrorCategory({ text })).toBe('unknown')
  })
})

describe('classifyErrorCategory invalid inline image', () => {
  const text =
    'Too many requests, please wait a moment (image/jpeg inlineData is not valid base64: string argument should contain only ASCII characters)'

  it('reports a non-ASCII inline image payload as a request error, not rate limiting', () => {
    expect(classifyErrorCategory({ text })).toBe('bad_request')
  })

  it('keeps rate_limit for a real HTTP 429', () => {
    expect(classifyErrorCategory({ text, status: 429 })).toBe('rate_limit')
  })
})

describe('Groq token rate limits with billing links (#31113)', () => {
  const text =
    '413: {"error":{"message":"Request too large for model llama-3.3-70b-versatile on tokens per minute (TPM): Limit 8000, Requested 15112. Please reduce your message size and try again. Visit https://console.groq.com/settings/billing to upgrade.","code":"rate_limit_exceeded"}}'

  it.each([undefined, 413, 429])('keeps a billing URL from overriding rate limiting at status %s', (status) => {
    expect(classifyErrorCategory({ text, status })).toBe('rate_limit')
    expect(isQuotaErrorMessage(text)).toBe(false)
  })

  it.each(['insufficient_quota', 'billing_hard_limit_reached', 'insufficient balance', 'Payment Required'])(
    'preserves genuine exhaustion alongside rate-limit wording: %s',
    (signal) => {
      expect(classifyErrorCategory({ text: `${text}\n${signal}`, status: 429 })).toBe('quota')
      expect(isQuotaErrorMessage(`${text}\n${signal}`)).toBe(true)
    }
  )

  it('keeps payment-required status ahead of a rate-limit message', () => {
    expect(classifyErrorCategory({ text, status: 402 })).toBe('quota')
  })
})

describe('credit-balance rejection classification', () => {
  it.each([
    'Request rejected (429) · Your credit balance is running low for account <organization id>, please recharge immediately to avoid service disruption',
    '余额不足，请充值'
  ])('prioritizes balance guidance over HTTP 429: %s', (text) => {
    expect(classifyErrorCategory({ text, status: 429 })).toBe('quota')
    expect(isQuotaErrorMessage(text)).toBe(true)
  })

  it('keeps an ordinary rate limit mentioning an account balance as rate limiting', () => {
    const text = 'Too many requests to the credit balance endpoint; retry later'
    expect(classifyErrorCategory({ text, status: 429 })).toBe('rate_limit')
    expect(isQuotaErrorMessage(text)).toBe(false)
  })

  it('classifies an OpenRouter max_tokens reservation as quota and parses the budgets (#25536)', () => {
    const text =
      'This request requires more credits, or fewer max_tokens. You requested up to 65536 tokens, but can only afford 64571.'
    expect(classifyErrorCategory({ text, status: 402 })).toBe('quota')
    expect(classifyErrorCategory({ text })).toBe('quota')
    expect(isQuotaErrorMessage(text)).toBe(true)
    expect(parseInsufficientCreditMaxTokens(text)).toEqual({ requested: 65536, affordable: 64571 })
    expect(parseInsufficientCreditMaxTokens('Payment Required')).toBeUndefined()
  })
})

describe('request payload size rejection', () => {
  it.each([undefined, 400, 413])('recognizes the reported wording with status %s', (status) => {
    expect(classifyErrorCategory({ text: 'Request payload is too large', status })).toBe('payload')
  })

  it.each([
    'Response is too large',
    'Response payload is too large',
    'Response payload too large',
    'Response body payload is too large',
    'Response body payload too large',
    'Response  payload is too large'
  ])('does not treat a large response as an oversized request: %s', (text) => {
    expect(classifyErrorCategory({ text })).toBe('unknown')
    expect(classifyErrorCategory({ text, status: 400 })).toBe('bad_request')
    expect(classifyErrorCategory({ text, status: 413 })).toBe('payload')
  })
})

describe('request body buffer limit', () => {
  it.each([undefined, 400, 413])('recognizes the proxy rejection with status %s', (status) => {
    expect(
      classifyErrorCategory({ text: '413 Failed to buffer the request body: length limit exceeded', status })
    ).toBe('payload')
  })

  it.each([
    'Failed to buffer the response body: length limit exceeded',
    'Failed to buffer the request body: connection closed'
  ])('does not infer a request size rejection from %s', (text) => {
    expect(classifyErrorCategory({ text })).not.toBe('payload')
  })
})

describe('classifyErrorCategory local VRAM and memory exhaustion', () => {
  it.each([
    'A context size of 24 is too large for the available VRAM',
    'A context size of 24 is too large for the available VRAM and RAM (including swap)',
    'Not enough VRAM to fit the model with the specified settings',
    'CUDA out of memory',
    'Vulkan out of memory',
    'ggml_backend_cuda: failed to allocate CUDA buffer'
  ])('classifies %s as prefill_memory for status-less and 400 errors', (text) => {
    expect(classifyErrorCategory({ text })).toBe('prefill_memory')
    expect(classifyErrorCategory({ text, status: 400 })).toBe('prefill_memory')
  })

  it('preserves structured server failure status ahead of memory exhaustion wording', () => {
    expect(classifyErrorCategory({ text: 'CUDA out of memory', status: 503 })).toBe('server')
  })
})

describe('provider request status recovery', () => {
  it.each([
    '400: Invalid image count',
    'HTTP 400 Invalid image count',
    'HTTP/1.1 400 Bad Request',
    'API Error: 400 Invalid image count',
    'HTTP 400.1',
    'API Error: 400/429',
    'Request rejected (400)',
    'API error (400)'
  ])('recovers the provider request marker: %s', (text) => {
    expect(extractProviderRequestStatus(text)).toBe(400)
    expect(extractHttpStatus(text)).toBe(400)
    expect(classifyErrorCategory({ text })).toBe('bad_request')
  })

  it.each([
    'Error code: 400 - At most 3 image(s) may be provided in one prompt.',
    '  eRrOr CoDe: 400: invalid request',
    'Error code: 400'
  ])('recovers a leading Error code marker: %s', (text) => {
    expect(extractProviderRequestStatus(text)).toBe(400)
    expect(extractHttpStatus(text)).toBe(400)
    expect(classifyErrorCategory({ text })).toBe('bad_request')
  })

  it.each([
    'The supplied image URL returned Error code: 400',
    'Error code: 400-01',
    'Error code: 400-A1',
    'Error code: 400.1',
    'Error code: 400/abc',
    'Error code: 4000',
    'Error code: 400ms',
    'exited with code 429'
  ])('ignores an embedded marker or non-HTTP code: %s', (text) => {
    expect(extractProviderRequestStatus(text)).toBeUndefined()
    expect(extractHttpStatus(text)).toBeUndefined()
    expect(classifyErrorCategory({ text })).toBe('unknown')
  })

  it('recovers a leading 429 only as a general HTTP status', () => {
    const text = 'Error code: 429 - Too many requests'
    expect(extractProviderRequestStatus(text)).toBeUndefined()
    expect(extractHttpStatus(text)).toBe(429)
  })

  it.each([
    [409, 'unknown'],
    [429, 'rate_limit']
  ] as const)('prefers structured status %i over the Error code text marker', (status, category) => {
    expect(classifyErrorCategory({ text: 'Error code: 400 - rejected', status })).toBe(category)
  })

  it.each([400, 404, 429, 500])('ignores nested resource HTTP %s in validation text', (status) => {
    const text = `invalid_request_error: The supplied image URL returned HTTP ${status}`
    expect(classifyErrorCategory({ text })).toBe('bad_request')
    expect(extractProviderRequestStatus(text)).toBeUndefined()
  })

  it('does not promote an embedded 400 without validation evidence', () => {
    const text = 'The supplied image URL returned HTTP 400'
    expect(extractProviderRequestStatus(text)).toBeUndefined()
    expect(classifyErrorCategory({ text })).toBe('unknown')
  })

  it('classifies a leading HTTP 5xx response mentioning timeout as server rather than network (#27974)', () => {
    const text =
      '500: {"type":"error","error":{"type":"api_error","message":"We were unable to start processing your request within the 900-second timeout limit. Please try again later."}}'
    expect(classifyErrorCategory({ text })).toBe('server')
    expect(classifyErrorCategory({ text: 'API Error: 503 Upstream timeout while queuing request' })).toBe('server')
    expect(classifyErrorCategory({ text: 'Error code: 503 - Processing timeout' })).toBe('server')
  })
})

describe('malformed tool argument JSON (#25401)', () => {
  const truncatedAskUserQuestion =
    'Invalid input for tool AskUserQuestion: JSON parsing failed: Text: {"questions": [{"description": "宋汐承接行业打压，沈时晞承接职场施压；两人都要有地位跃升。不再加人。", "label": "就用宋汐+沈时晞（推荐）"}, {"description": "新增一位起点最低的女主，后期跃'

  it.each([
    ['write', '{"path":"draft.md","content":"unfinished markdown'],
    ['AskUserQuestion', '{"questions":[{"label":"connection reset']
  ])('identifies truncated %s arguments as parse, not transport', (toolName, input) => {
    const text = `Invalid input for tool ${toolName}: JSON parsing failed: Text: ${input}`
    expect(classifyErrorCategory({ text })).toBe('parse')
  })

  it('identifies the truncated AskUserQuestion payload from the report as parse', () => {
    expect(classifyErrorCategory({ text: truncatedAskUserQuestion })).toBe('parse')
  })

  it('identifies a stream-banner-wrapped diagnostic as parse, not stream/network', () => {
    const text = `响应传输中断，请检查网络稳定性或重试 (${truncatedAskUserQuestion})`
    expect(classifyErrorCategory({ text })).toBe('parse')
  })

  it('identifies a retry-wrapped diagnostic as parse', () => {
    const text = `Failed after 2 attempts. Last error: ${truncatedAskUserQuestion}`
    expect(classifyErrorCategory({ text })).toBe('parse')
  })

  it.each(['fetch failed', 'connection reset', 'ETIMEDOUT', 'insufficient_balance'])(
    'keeps tool input containing "%s" as parse',
    (keyword) => {
      const text = `Invalid input for tool AskUserQuestion: JSON parsing failed: Text: {"questions":[{"label":"${keyword} truncated`
      expect(classifyErrorCategory({ text })).toBe('parse')
    }
  )

  it('keeps a structured 5xx ahead of the tool diagnostic', () => {
    expect(classifyErrorCategory({ status: 503, text: truncatedAskUserQuestion })).toBe('server')
  })
})

describe('local provider resolution failures (#25414)', () => {
  it.each([
    "Provider with id 'custom-provider-1' not found",
    "Provider with id 'my-network-provider' not found",
    "Provider with id 'stream-proxy-1' not found",
    "Provider with id 'billing-group' not found",
    "Provider with id 'team's-relay' not found",
    "Provider with id 'team\nrelay' not found"
  ])('classifies %s as model when no HTTP status is present', (text) => {
    expect(classifyErrorCategory({ text })).toBe('model')
  })

  it.each([
    [401, 'auth'],
    [402, 'quota'],
    [403, 'permission'],
    [429, 'rate_limit'],
    [503, 'server']
  ] as const)(
    'preserves HTTP %i diagnosis when an upstream gateway reports missing-provider text',
    (status, expected) => {
      expect(classifyErrorCategory({ text: "Provider with id 'custom-1' not found", status })).toBe(expected)
    }
  )
})

describe('tool-schema validation mentioning MCP tool ids (#26754)', () => {
  const unsafeOneOf =
    'Tool "mcp__schema_server__unsafe" has a maxLength above 10000 inside not, if, oneOf, or a contains subschema limited by maxContains that cannot be removed safely.'
  const unsafeReference =
    'Tool "mcp__schema_server__unsafe" has a maxLength above 10000 in a schema with references that cannot be removed safely.'
  const invalidMaxLength =
    'Tool "mcp__schema_server__unsafe" has an invalid maxLength. Expected a non-negative integer.'

  it.each([unsafeOneOf, unsafeReference, invalidMaxLength])(
    'does not report a CherryIN schema rejection as an MCP connection failure: %s',
    (text) => {
      expect(isMcpErrorMessage(text)).toBe(false)
      // Matches the non-MCP tool behavior: unknown without a status, bad_request with HTTP 400.
      expect(classifyErrorCategory({ text })).toBe('unknown')
      expect(classifyErrorCategory({ text, status: 400 })).toBe('bad_request')
    }
  )

  it('matches the non-MCP tool rejection behavior', () => {
    const text =
      'Tool "workflow" has a maxLength above 10000 inside not, if, oneOf, or a contains subschema limited by maxContains that cannot be removed safely.'
    expect(isMcpErrorMessage(text)).toBe(false)
    expect(classifyErrorCategory({ text })).toBe('unknown')
    expect(classifyErrorCategory({ text, status: 400 })).toBe('bad_request')
  })

  it.each([
    'MCP connection failed: ConnectionRefused (tool mcp__schema_server__unsafe)',
    'mcp__schema_server__unsafe failed to connect: ECONNREFUSED'
  ])('keeps a genuine MCP failure mentioning a tool id as mcp: %s', (text) => {
    expect(isMcpErrorMessage(text)).toBe(true)
    expect(classifyErrorCategory({ text })).toBe('mcp')
  })

  it('leaves a bare MCP tool mention without failure semantics unclassified', () => {
    const text = 'Tool "mcp__schema_server__unsafe" finished successfully.'
    expect(isMcpErrorMessage(text)).toBe(false)
    expect(classifyErrorCategory({ text })).toBe('unknown')
  })
})

describe('HTTP/2 Chromium transport errors', () => {
  it.each(['net::ERR_HTTP2_PROTOCOL_ERROR', 'net::ERR_HTTP2_PING_FAILED', 'net::ERR_HTTP2_SERVER_REFUSED_STREAM'])(
    'classifies %s as stream',
    (text) => {
      expect(classifyErrorCategory({ text })).toBe('stream')
    }
  )
})

describe('quoted moderation wording echoed in parameter diagnostics (#28022)', () => {
  const sensenova = 'Inappropriate input/output rejected for security reasons'
  const dashscope = 'Input text data may contain inappropriate content.'

  it.each([
    `Invalid value for 'response_format': "${sensenova}"`,
    `Invalid value for 'response_format': '${sensenova}'`,
    `Invalid value for 'response_format': \`${sensenova}\``,
    `Invalid value for 'response_format': “${sensenova}”`,
    `Invalid value for 'response_format': ‘${sensenova}’`,
    `Invalid value "${sensenova}" for parameter 'response_format'`,
    'Invalid value for \'response_format\': "This request was \\"blocked by safety\\" policy"',
    `参数 response_format 无效："${sensenova}"`,
    `Invalid value for 'response_format': "This request was blocked by our content filtering policy."`,
    `Invalid value for 'response_format': "Your request was rejected as a result of our safety system"`,
    `Invalid value for 'response_format': "blocked by safety"`,
    `Invalid value for 'response_format': "Request was blocked due to safety_settings"`,
    `Invalid value for 'response_format': "Content exists risk"`,
    `Invalid value for 'response_format': "FinishReason: SAFETY"`,
    `Invalid value for 'response_format': "safety"`,
    `Invalid value for 'response_format': "content_filter"`,
    `Invalid value for 'response_format': "content_policy_violation"`,
    'Unknown field "safety"',
    "Invalid value for 'response_format': 'It\\'s blocked by safety'",
    "Invalid value for 'response_format': 'It's blocked by safety'",
    JSON.stringify({
      detail: [
        {
          loc: ['body', 'response_format'],
          msg: 'Input should be a valid dictionary',
          input: sensenova
        }
      ]
    })
  ])('does not misclassify echoed parameter diagnostic as content: %s', (text) => {
    expect(classifyErrorCategory({ text })).toBe('unknown')
    expect(classifyErrorCategory({ text, status: 400 })).toBe('bad_request')
  })

  it('keeps HTTP 400 JSON envelope quoting SenseNova refusal as bad_request', () => {
    const text = `HTTP 400 ${JSON.stringify({
      error: {
        message: `Invalid value for 'response_format': "${sensenova}"`,
        type: 'invalid_request_error',
        param: 'response_format',
        code: 'invalid_value'
      }
    })}`

    expect(classifyErrorCategory({ text })).toBe('bad_request')
    expect(classifyErrorCategory({ text, status: 400 })).toBe('bad_request')
  })

  it.each([
    [`Invalid value for 'response_format': "${dashscope}"`, 'unknown'],
    [`Invalid parameter 'response_format': '${dashscope}'`, 'unknown'],
    [`Invalid value for 'response_format': '{"message": "${dashscope}"}'`, 'unknown'],
    [
      JSON.stringify({
        error: {
          message: `Invalid value for 'response_format': "${dashscope}"`,
          type: 'invalid_request_error',
          param: 'response_format',
          code: 'invalid_parameter'
        }
      }),
      'bad_request'
    ],
    [
      `data: ${JSON.stringify({
        error: {
          code: 'invalid_parameter',
          message: `Invalid value for 'response_format': "${dashscope}"`
        }
      })}`,
      'unknown'
    ]
  ] as const)(
    'does not treat echoed DashScope moderation sentence as content (#28032): %s',
    (text, statuslessCategory) => {
      expect(isDashScopeModerationError(text.toLowerCase())).toBe(false)
      expect(classifyErrorCategory({ text })).toBe(statuslessCategory)
      expect(classifyErrorCategory({ text, status: 400 })).toBe('bad_request')
    }
  )

  it('keeps genuine DashScope moderation frames ending with trailing SSE DONE as content', () => {
    const frame = `data: ${JSON.stringify({
      error: { code: 'data_inspection_failed', param: null, message: dashscope, type: 'data_inspection_failed' },
      id: 'chatcmpl-123'
    })}\r\n\r\ndata: [DONE]`

    expect(isDashScopeModerationError(frame.toLowerCase())).toBe(true)
    expect(classifyErrorCategory({ text: frame, status: 400 })).toBe('content')
  })

  it.each([
    "Your request can't be processed because it doesn't meet our safety policy.",
    'Your prompt "hello world" was blocked by safety.',
    'Your request was blocked by our "safety system".',
    'Invalid value for \'response_format\': "foo"; Your request was blocked by our safety system.',
    'Invalid value for \'response_format\': "foo"; Your request was blocked by our "safety system".',
    'Invalid value for \'temperature\': -1; Generation stopped: finishReason="SAFETY"',
    'Invalid value for \'response_format\': "foo", Generation stopped: finishReason="SAFETY"',
    JSON.stringify({ candidates: [{ finishReason: 'SAFETY' }] }),
    'Generation stopped: finishReason="SAFETY"',
    JSON.stringify({ error: { code: 'invalid_parameter', message: 'Generation stopped: finishReason="SAFETY"' } }),
    JSON.stringify({
      error: {
        code: 'invalid_parameter',
        message: 'Invalid value for \'temperature\': -1; Your request was blocked by our "safety system".'
      }
    }),
    'Your request was rejected for "safety" reasons',
    JSON.stringify({ error: { code: 'data_inspection_failed', message: 'Rejected input: "hello world"' } })
  ])('preserves genuine content classification for %s', (text) => {
    expect(classifyErrorCategory({ text })).toBe('content')
    expect(classifyErrorCategory({ text, status: 400 })).toBe('content')
  })

  it('preserves independent moderation signals when structured parameter codes are supplied separately', () => {
    expect(
      classifyErrorCategory({
        text: 'Generation stopped: finishReason="SAFETY"',
        codes: 'invalid_parameter',
        status: 400
      })
    ).toBe('content')
    expect(
      classifyErrorCategory({
        text: 'Request declined.',
        codes: 'data_inspection_failed',
        status: 400
      })
    ).toBe('content')
  })

  it.each([
    'Invalid "safety" value',
    'Field "safety" is not supported',
    JSON.stringify({ error: { message: 'data_inspection_failed' } }),
    JSON.stringify({
      error: {
        code: 'invalid_parameter',
        message: 'Invalid parameter: response_format\nReceived:\ndata_inspection_failed'
      }
    }),
    `data: ${JSON.stringify({
      error: {
        code: 'invalid_parameter',
        message: 'Invalid parameter: response_format\nReceived:\ndata_inspection_failed'
      }
    })}`,
    JSON.stringify({
      error: {
        code: 'invalid_parameter',
        message: 'Received:\n"code":"data_inspection_failed"'
      }
    })
  ])('does not infer content when data_inspection_failed or safety appears only in validation text: %s', (text) => {
    expect(isDashScopeModerationError(text.toLowerCase())).toBe(false)
    expect(classifyErrorCategory({ text, status: 400 })).toBe('bad_request')
  })

  it('does not treat embedded data_inspection_failed message lines as codes when structured codes are supplied separately', () => {
    expect(
      classifyErrorCategory({
        text: 'Invalid parameter: response_format\nReceived:\ndata_inspection_failed',
        codes: 'invalid_parameter',
        status: 400
      })
    ).toBe('bad_request')
  })

  it.each([
    `Invalid value for 'response_format':\n"${sensenova}"`,
    `Invalid value for 'response_format':\n  "${sensenova}"`,
    `Invalid parameter: response_format\nReceived:\n"${sensenova}"`
  ])('ignores newline-formatted quoted parameter echoes: %s', (text) => {
    expect(classifyErrorCategory({ text, codes: 'invalid_parameter', status: 400 })).toBe('bad_request')
    expect(classifyErrorCategory({ text, status: 400 })).toBe('bad_request')
  })

  it.each([
    `Invalid parameter: response_format; Received: "${sensenova}"`,
    `Invalid parameter: response_format. Received: "${sensenova}"`,
    `Invalid parameter: response_format;\nReceived: "${sensenova}"`,
    `Invalid parameter: response_format.\nReceived:\n"${sensenova}"`,
    JSON.stringify({
      error: {
        message: `Invalid parameter: response_format; Received: "${sensenova}"`,
        type: 'invalid_request_error',
        param: 'response_format'
      }
    })
  ])('ignores semicolon/period-delimited Received parameter echoes without parameter error codes: %s', (text) => {
    expect(classifyErrorCategory({ text, codes: 'invalid_request_error', status: 400 })).toBe('bad_request')
    expect(classifyErrorCategory({ text, status: 400 })).toBe('bad_request')
  })

  it('preserves moderation content when unrelated prose separates a parameter diagnostic from Received', () => {
    expect(
      classifyErrorCategory({
        text: `Invalid parameter: foo. Request declined by moderation. Received: "${sensenova}"`,
        codes: 'invalid_request_error',
        status: 400
      })
    ).toBe('content')
    expect(
      classifyErrorCategory({
        text: `Request declined; Received: "${sensenova}"`,
        codes: 'invalid_request_error',
        status: 400
      })
    ).toBe('content')
    expect(
      classifyErrorCategory({
        text: 'Invalid parameter: foo; Generation stopped: finishReason="SAFETY"',
        codes: 'invalid_request_error',
        status: 400
      })
    ).toBe('content')
  })

  it('keeps independent moderation lines after parameter diagnostics without a continuation delimiter as content', () => {
    expect(
      classifyErrorCategory({
        text: 'Invalid parameter: foo\n"SAFETY"',
        codes: 'invalid_parameter',
        status: 400
      })
    ).toBe('content')
    expect(
      classifyErrorCategory({
        text: 'Invalid parameter: foo\nGeneration stopped: finishReason="SAFETY"',
        codes: 'invalid_parameter',
        status: 400
      })
    ).toBe('content')
  })

  it.each(['', 'bad_request'])('preserves standalone data_inspection_failed when codes=%j', (codes) => {
    expect(
      classifyErrorCategory({
        text: 'Request declined.\ndata_inspection_failed',
        codes,
        status: 400
      })
    ).toBe('content')
  })
})

describe('classifyErrorCategory refusal finish reason', () => {
  it.each(['refusal', 'REFUSAL'])('classifies finishReason %j as content', (finishReason) => {
    expect(classifyErrorCategory({ finishReason })).toBe('content')
  })
})

describe('classifyErrorCategory AI SDK tool-input parse failures (#25237, #25401)', () => {
  it.each([
    'Invalid input for tool write: JSON parsing failed: Text: {"path": "/workspace/doc.md", "content": "# Heading\\nUnclosed',
    'Invalid input for tool AskUserQuestion: JSON parsing failed: Text: {"questions": [{"description": "截断内容',
    'Invalid input for tool write: JSON parsing failed.',
    'Invalid input for tool write: Type validation failed: Value: {"path": 123}.\nError message: Expected string',
    'JSON parsing failed: Text: {"partial": true'
  ])('classifies tool-input parse wording as parse: %s', (text) => {
    expect(classifyErrorCategory({ text })).toBe('parse')
    expect(classifyErrorCategory({ text, status: 200 })).toBe('parse')
  })

  it('keeps the tool-input parse diagnosis when embedded payload prose mentions other error keywords', () => {
    const text =
      'Invalid input for tool write: JSON parsing failed: Text: {"path": "/workspace/guide.md", "content": "# Safety, Network Timeout, Unauthorized, Forbidden, Rate Limit, Quota, OCR, Embedding'

    expect(classifyErrorCategory({ text })).toBe('parse')
  })

  it('classifies a retry-prefixed tool-input parse failure as parse', () => {
    const text =
      'Failed after 2 attempts. Last error: Invalid input for tool write: JSON parsing failed: Text: {"content": "network timeout"'

    expect(classifyErrorCategory({ text })).toBe('parse')
  })

  it.each([
    [400, 'bad_request'],
    [401, 'auth'],
    [429, 'rate_limit'],
    [500, 'server']
  ] as const)('keeps structured HTTP %i ahead of tool-input parse wording', (status, category) => {
    expect(
      classifyErrorCategory({
        status,
        text: 'Invalid input for tool write: JSON parsing failed: Text: {"path": "/workspace/doc.md"'
      })
    ).toBe(category)
  })

  it('keeps HTTP 400 request JSON parsing rejections as bad_request', () => {
    expect(classifyErrorCategory({ status: 400, text: 'Request body JSON parsing failed' })).toBe('bad_request')
    expect(classifyErrorCategory({ status: 400, text: 'JSON parsing failed: unexpected EOF' })).toBe('bad_request')
  })

  it('classifies large multiline whitespace-heavy errors in linear time', () => {
    const text = `Claude Code failed:\n${' \n'.repeat(50_000)}unexpected exit`
    const startedAt = performance.now()
    expect(classifyErrorCategory({ text })).toBe('unknown')
    expect(performance.now() - startedAt).toBeLessThan(100)
  })

  it('keeps a content-filter finish reason ahead of tool-input parse wording', () => {
    expect(
      classifyErrorCategory({
        finishReason: 'safety',
        text: 'Invalid input for tool write: JSON parsing failed: Text: {"path": "/workspace/doc.md"'
      })
    ).toBe('content')
  })

  it('classifies JSON-serialized statusless tool-input diagnostics ahead of embedded transport prose', () => {
    const serialized = JSON.stringify({
      error: {
        message: 'Invalid input for tool write: JSON parsing failed: Text: {"content": "connection reset"'
      }
    })
    expect(classifyErrorCategory({ text: serialized })).toBe('parse')
  })

  it('keeps sanitized tool-less diagnostics as parse without status and bad_request on HTTP 400', () => {
    for (const text of [
      'Invalid input for tool: JSON parsing failed.',
      'Invalid input for tool: Type validation failed.'
    ]) {
      expect(classifyErrorCategory({ text })).toBe('parse')
      expect(classifyErrorCategory({ status: 400, text })).toBe('bad_request')
    }
  })
})

describe('OpenAI Responses missing item reference 404 (#30037)', () => {
  it('classifies HTTP 404 Item with id not found as bad_request rather than model', () => {
    expect(
      classifyErrorCategory({
        status: 404,
        text: "Item with id 'msg_09e008217cfea1af016b2e10be542887d1a919cb5df7c4afe8' not found. (tid: 2026122506442795097758085006178)"
      })
    ).toBe('bad_request')
  })

  it('keeps real model-not-found HTTP 404 errors classified as model', () => {
    expect(
      classifyErrorCategory({
        status: 404,
        text: "The model 'gpt-4o-mini' does not exist"
      })
    ).toBe('model')
  })
})

describe('provider tool schema rejection mentioning MCP tool ids (#31195)', () => {
  const issuePayload =
    '400: {"error":{"message":"Invalid schema for function \'mcp__<server-id>__<tool>\': schema must have type \'object\' and not have \'oneOf\'/\'anyOf\'/\'allOf\'/\'enum\'/\'const\'/\'not\' at the top level.","type":"AI_APICallError","param":{"statusCode":400,"name":"AI_APICallError","isRetryable":false},"code":"bad_request"}}'
  const qaPayload =
    "Invalid schema for function 'mcp__qa_oneof_31195__oneof_tool': schema must have type 'object' and not have 'oneOf'/'anyOf'/'allOf'/'enum'/'const'/'not' at the top level."

  it.each([issuePayload, qaPayload])('classifies provider schema rejection as bad_request, never mcp: %s', (text) => {
    expect(isToolSchemaRejectionMessage(text)).toBe(true)
    expect(isMcpErrorMessage(text)).toBe(false)
    expect(classifyErrorCategory({ text, status: 400 })).toBe('bad_request')
  })

  it('recovers bad_request from the leading 400 prefix on the raw Issue #31195 payload', () => {
    expect(classifyErrorCategory({ text: issuePayload })).toBe('bad_request')
  })

  it('still classifies genuine MCP connection failures mentioning mcp__ tool ids as mcp', () => {
    const text = 'MCP connection failed while calling mcp__qa_oneof_31195__oneof_tool'
    expect(isToolSchemaRejectionMessage(text)).toBe(false)
    expect(isMcpErrorMessage(text)).toBe(true)
    expect(classifyErrorCategory({ text })).toBe('mcp')
  })
})

describe('Chromium resource exhaustion errors (#31695)', () => {
  const openAi500 =
    '500: {"error":{"message":"net::ERR_INSUFFICIENT_RESOURCES","type":"server_error","code":"internal_error"}}'
  const openAi500WithCause =
    '500: {"error":{"cause":{"name":"Error","message":"net::ERR_INSUFFICIENT_RESOURCES"},"message":"net::ERR_INSUFFICIENT_RESOURCES","type":"server_error","code":"internal_error"}}'
  const openAi500Oom =
    '500: {"error":{"message":"net::ERR_OUT_OF_MEMORY","type":"server_error","code":"internal_error"}}'
  const anthropic500 = '500: {"type":"error","error":{"type":"api_error","message":"net::ERR_INSUFFICIENT_RESOURCES"}}'
  const gemini500 = '500: {"error":{"code":500,"message":"net::ERR_INSUFFICIENT_RESOURCES","status":"INTERNAL"}}'

  it.each([
    'net::ERR_INSUFFICIENT_RESOURCES',
    'net::ERR_OUT_OF_MEMORY',
    'Error: net::ERR_INSUFFICIENT_RESOURCES',
    'fetch failed: net::ERR_INSUFFICIENT_RESOURCES'
  ])('classifies bare or wrapped Chromium resource error %s as insufficient_resources', (text) => {
    expect(classifyErrorCategory({ text })).toBe('insufficient_resources')
  })

  it.each([
    ['OpenAI 500 without cause', openAi500],
    ['OpenAI 500 with cause', openAi500WithCause],
    ['OpenAI 500 out of memory', openAi500Oom],
    ['Anthropic 500', anthropic500],
    ['Gemini 500', gemini500]
  ])('classifies gateway %s envelope as insufficient_resources', (_label, text) => {
    expect(classifyErrorCategory({ text })).toBe('insufficient_resources')
    expect(classifyErrorCategory({ text, status: 500 })).toBe('insufficient_resources')
  })

  it('keeps net::ERR_CONNECTION_REFUSED as network', () => {
    expect(classifyErrorCategory({ text: 'net::ERR_CONNECTION_REFUSED' })).toBe('network')
  })

  it('does not match generic prose mentioning insufficient resources', () => {
    expect(classifyErrorCategory({ text: 'The server has insufficient resources right now' })).toBe('unknown')
  })

  it.each([
    [
      'non-bare error message in 500 envelope',
      '500: {"error":{"message":"Upstream failed with net::ERR_INSUFFICIENT_RESOURCES","type":"server_error","code":"internal_error"}}',
      undefined
    ],
    [
      'non-gateway synthetic 500 envelope',
      '500: {"error":{"message":"net::ERR_INSUFFICIENT_RESOURCES","type":"upstream_error","code":"provider_500"}}',
      undefined
    ],
    [
      'non-resource Chromium error inside 500 envelope',
      '500: {"error":{"message":"net::ERR_CONNECTION_REFUSED","type":"server_error","code":"internal_error"}}',
      undefined
    ],
    [
      'HTTP 503 envelope carrying net::ERR_INSUFFICIENT_RESOURCES',
      '503: {"error":{"message":"net::ERR_INSUFFICIENT_RESOURCES","type":"server_error","code":"internal_error"}}',
      undefined
    ],
    ['HTTP 504 timeout', '504: Upstream request timed out', undefined],
    ['explicit 503 with fetch failed', 'fetch failed', 503],
    ['explicit 503 overriding 500 envelope text', openAi500, 503]
  ])('keeps %s classified as server', (_label, text, status) => {
    expect(classifyErrorCategory({ text, status })).toBe('server')
  })

  it('matches only bare Chromium resource error codes with isChromiumResourceErrorCode', () => {
    expect(isChromiumResourceErrorCode('net::ERR_INSUFFICIENT_RESOURCES')).toBe(true)
    expect(isChromiumResourceErrorCode('net::ERR_OUT_OF_MEMORY')).toBe(true)
    expect(isChromiumResourceErrorCode('Error: net::ERR_INSUFFICIENT_RESOURCES')).toBe(false)
    expect(isChromiumResourceErrorCode('net::ERR_CONNECTION_REFUSED')).toBe(false)
    expect(isChromiumResourceErrorCode('insufficient resources')).toBe(false)
  })

  it('extracts only valid gateway 500 Chromium resource envelopes', () => {
    expect(extractGateway500ChromiumResourceError(openAi500)).toBe('net::ERR_INSUFFICIENT_RESOURCES')
    expect(extractGateway500ChromiumResourceError(openAi500WithCause)).toBe('net::ERR_INSUFFICIENT_RESOURCES')
    expect(extractGateway500ChromiumResourceError(openAi500Oom)).toBe('net::ERR_OUT_OF_MEMORY')
    expect(extractGateway500ChromiumResourceError(anthropic500)).toBe('net::ERR_INSUFFICIENT_RESOURCES')
    expect(extractGateway500ChromiumResourceError(gemini500)).toBe('net::ERR_INSUFFICIENT_RESOURCES')
    expect(extractGateway500ChromiumResourceError('500: not-json')).toBeUndefined()
    expect(
      extractGateway500ChromiumResourceError(
        '503: {"error":{"message":"net::ERR_INSUFFICIENT_RESOURCES","type":"server_error","code":"internal_error"}}'
      )
    ).toBeUndefined()
    expect(
      extractGateway500ChromiumResourceError(
        '500: {"error":{"message":"net::ERR_CONNECTION_REFUSED","type":"server_error","code":"internal_error"}}'
      )
    ).toBeUndefined()
    expect(
      extractGateway500ChromiumResourceError(
        '500: {"error":{"message":"prefix net::ERR_INSUFFICIENT_RESOURCES","type":"server_error","code":"internal_error"}}'
      )
    ).toBeUndefined()
  })
})
