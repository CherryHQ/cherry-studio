import { describe, expect, it } from 'vitest'

import { openaiThoughtSignatureCacheKey, type OpenAiThoughtSignatureKeyInput } from '../reasoningCache'

const base: OpenAiThoughtSignatureKeyInput = {
  replayRouteId: 'route-1',
  agentSessionId: 'session-A',
  agentContextId: 'ctx-1',
  cacheSessionId: 'cache-1',
  ordinal: 0,
  toolCallId: 'call_0',
  toolName: 'read',
  input: { path: 'a.ts', options: { line: 1, col: 2 } }
}

describe('openaiThoughtSignatureCacheKey', () => {
  it.each([
    ['replayRouteId', { replayRouteId: 'route-2' }],
    ['agentSessionId', { agentSessionId: 'session-B' }],
    ['agentContextId', { agentContextId: 'ctx-2' }],
    ['cacheSessionId', { cacheSessionId: 'cache-2' }],
    ['ordinal', { ordinal: 1 }],
    ['toolCallId', { toolCallId: 'call_1' }],
    ['toolName', { toolName: 'write' }],
    ['input', { input: { path: 'b.ts', options: { line: 1, col: 2 } } }]
  ] as const)('produces a distinct key when %s differs', (_field, override) => {
    expect(openaiThoughtSignatureCacheKey({ ...base, ...override })).not.toBe(openaiThoughtSignatureCacheKey(base))
  })

  it('produces identical keys regardless of object key order and trims toolName', () => {
    const reordered: OpenAiThoughtSignatureKeyInput = {
      ...base,
      toolName: '  read  ',
      input: { options: { col: 2, line: 1 }, path: 'a.ts' }
    }
    expect(openaiThoughtSignatureCacheKey(reordered)).toBe(openaiThoughtSignatureCacheKey(base))
  })
})
