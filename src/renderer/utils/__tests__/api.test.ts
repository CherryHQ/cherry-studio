import { describe, expect, it, vi } from 'vitest'

import { formatVertexApiHost, splitApiKeyString, validateApiHost } from '../api'

describe('api', () => {
  describe('splitApiKeyString', () => {
    it('should split comma-separated keys', () => {
      const input = 'key1,key2,key3'
      const result = splitApiKeyString(input)
      expect(result).toEqual(['key1', 'key2', 'key3'])
    })

    it('should trim spaces around keys', () => {
      const input = ' key1 , key2 ,key3 '
      const result = splitApiKeyString(input)
      expect(result).toEqual(['key1', 'key2', 'key3'])
    })

    it('should handle escaped commas', () => {
      const input = 'key1,key2\\,withcomma,key3'
      const result = splitApiKeyString(input)
      expect(result).toEqual(['key1', 'key2,withcomma', 'key3'])
    })

    it('should handle multiple escaped commas', () => {
      const input = 'key1\\,withcomma1,key2\\,withcomma2'
      const result = splitApiKeyString(input)
      expect(result).toEqual(['key1,withcomma1', 'key2,withcomma2'])
    })

    it('should ignore empty keys', () => {
      const input = 'key1,,key2, ,key3'
      const result = splitApiKeyString(input)
      expect(result).toEqual(['key1', 'key2', 'key3'])
    })

    it('should return empty array for empty string', () => {
      const input = ''
      const result = splitApiKeyString(input)
      expect(result).toEqual([])
    })

    it('should handle only one key', () => {
      const input = 'singlekey'
      const result = splitApiKeyString(input)
      expect(result).toEqual(['singlekey'])
    })

    it('should handle only escaped comma', () => {
      const input = 'key\\,withcomma'
      const result = splitApiKeyString(input)
      expect(result).toEqual(['key,withcomma'])
    })

    it('should handle all keys with spaces and escaped commas', () => {
      const input = ' key1 , key2\\,withcomma , key3 '
      const result = splitApiKeyString(input)
      expect(result).toEqual(['key1', 'key2,withcomma', 'key3'])
    })
  })

  describe('validateApiHost', () => {
    it('accepts empty or whitespace-only host', () => {
      expect(validateApiHost('')).toBe(true)
      expect(validateApiHost('   ')).toBe(true)
    })

    it.each([
      'https://example .com/v1',
      'https:// example.com/v1',
      'https://example.com /v1',
      'https://example .com:8080/v1',
      'https://example%20.com/v1',
      'https://example\t.com/v1',
      'https://example\n.com/v1',
      'https://example\r.com/v1',
      'https://example\u00a0.com/v1',
      'https://example\u3000.com/v1',
      'https://   /v1',
      'https://user:pass@example .com/v1',
      'http://[::1 ]/v1',
      'https://exam\tple.test/v1',
      'https:////exam\tple.test/v1',
      'https:////example .com/v1',
      'https:////example\n.com/v1',
      'https:////example\r.com/v1',
      'https:///exam\tple.test/v1',
      'https:////user:pass@exam\tple.test/v1',
      'https:////[::\t1]:8080/v1',
      'https:////example.test:80\t80/v1',
      'https:/exam\tple.test/v1',
      'https:exam\tple.test/v1',
      'https:\\\\exam\tple.test/v1',
      'https://\\exam\tple.test/v1',
      'ht\ttps://exam\tple.test/v1',
      'https:\t//exam\tple.test/v1',
      'https:/\t/exam\tple.test/v1',
      '\u0001https://exam\tple.test/v1',
      'https://user:pass@/v1',
      'https:////example.test/v1',
      'https:///example.test/v1',
      'https:/example.test/v1',
      'https:example.test/v1',
      'https:\\\\example.test/v1',
      'abc',
      'ftp://x',
      '://example.com'
    ])('rejects invalid API address %j', (input) => {
      expect(validateApiHost(input)).toBe(false)
    })

    it.each(['https://example .com/v1', 'https:////example .com/v1', 'https://example%20.com/v1'])(
      'rejects %s even when Chromium returns an encoded hostname',
      (input) => {
        vi.stubGlobal(
          'URL',
          class {
            protocol = 'https:'
            hostname = 'example%20.com'
            host = 'example%20.com'
            href = 'https://example%20.com/v1'
          }
        )
        try {
          expect(validateApiHost(input)).toBe(false)
        } finally {
          vi.unstubAllGlobals()
        }
      }
    )

    it.each([
      'HTTPS://api.example.com/v1',
      'http://localhost:11434',
      'https://api.example.com:8443/custom/v2/?a=1#',
      'http://127.0.0.1:8080/v1',
      'http://[::1]:8080/v1',
      'http://[2001:db8::1]/v1',
      'http://[::ffff:192.0.2.128]:8080/v1',
      'http://my_service:8080/v1',
      'https://xn--r8jz45g.jp/v1',
      'https://例え.jp/v1',
      '  https://api.example.com/v1  ',
      'https://user:pass word@example.com/a b?q=c d#'
    ])('accepts valid API address %s', (input) => {
      expect(validateApiHost(input)).toBe(true)
    })

    it('rejects unsupported protocols', () => {
      expect(validateApiHost('ftp://api.example.com')).toBe(false)
    })

    it('validates supported endpoint fragments when using hash suffix', () => {
      expect(validateApiHost('https://api.example.com/v1/chat/completions#')).toBe(true)
      expect(validateApiHost('https://api.example.com/v1/unknown#')).toBe(true)
    })
  })

  describe('formatVertexApiHost', () => {
    const baseInput = { project: 'test-project', location: 'us-central1' }

    it('builds default google endpoint when host absent', () => {
      expect(formatVertexApiHost({ ...baseInput, apiHost: '' })).toBe(
        'https://us-central1-aiplatform.googleapis.com/v1/projects/test-project/locations/us-central1'
      )
    })

    it('prefers default endpoint when host ends with google domain', () => {
      expect(formatVertexApiHost({ ...baseInput, apiHost: 'https://aiplatform.googleapis.com' })).toBe(
        'https://us-central1-aiplatform.googleapis.com/v1/projects/test-project/locations/us-central1'
      )
    })

    it('treats an explicit default port as the official host', () => {
      expect(formatVertexApiHost({ ...baseInput, apiHost: 'https://aiplatform.googleapis.com:443' })).toBe(
        'https://us-central1-aiplatform.googleapis.com/v1/projects/test-project/locations/us-central1'
      )
    })

    it('treats a trailing-sharp official host as the official host', () => {
      expect(formatVertexApiHost({ ...baseInput, apiHost: 'https://aiplatform.googleapis.com#' })).toBe(
        'https://us-central1-aiplatform.googleapis.com/v1/projects/test-project/locations/us-central1'
      )
    })

    it('preserves a non-default port as a custom override', () => {
      expect(formatVertexApiHost({ ...baseInput, apiHost: 'https://aiplatform.googleapis.com:8443' })).toBe(
        'https://aiplatform.googleapis.com:8443/v1'
      )
    })

    it('appends api version to custom host', () => {
      expect(formatVertexApiHost({ ...baseInput, apiHost: 'https://custom.googleapis.com/vertex' })).toBe(
        'https://custom.googleapis.com/vertex/v1'
      )
    })

    it('uses global endpoint when location equals global', () => {
      expect(formatVertexApiHost({ project: 'global-project', location: 'global', apiHost: '' })).toBe(
        'https://aiplatform.googleapis.com/v1/projects/global-project/locations/global'
      )
    })
  })
})
