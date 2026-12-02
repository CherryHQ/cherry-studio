import { describe, expect, it } from 'vitest'

import { templateToRegex } from '@shared/data/cache/templateKey'

import { upstreamRequestIdCacheKey } from '../upstreamRequestId'

describe('upstreamRequestIdCacheKey', () => {
  it('preserves message and kind identity in a shared-cache-safe segment', () => {
    const keys = ['a:b/c.d', 'a b', 'aé', 'a爱', 'a🙂', ''].flatMap((id) => [
      upstreamRequestIdCacheKey('chat', id),
      upstreamRequestIdCacheKey('agent-session', id)
    ])
    const matcher = templateToRegex('message.upstream_request_id.${messageKey}')
    expect(keys.every((key) => matcher.test(key))).toBe(true)
    expect(new Set(keys).size).toBe(keys.length)
    expect(upstreamRequestIdCacheKey('chat', 'é')).toBe('message.upstream_request_id.636861743ac3a9')
  })
})
