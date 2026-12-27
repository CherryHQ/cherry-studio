import { describe, expect, it } from 'vitest'

import { ENDPOINT_TYPE } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import {
  CHERRYIN_ALLOWED_HOSTS,
  CHERRYIN_DEFAULT_HOST,
  CHERRYIN_OFFERED_HOSTS,
  getCherryInApiHost,
  isCherryInAllowedHost
} from '../cherryin'

const providerWithBaseUrl = (baseUrl: string) =>
  ({
    endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl } }
  }) as unknown as Provider

describe('CherryIN host lists', () => {
  it('offers only hosts the allowlist accepts, and defaults to an allowed host', () => {
    for (const host of CHERRYIN_OFFERED_HOSTS) {
      expect(CHERRYIN_ALLOWED_HOSTS).toContain(host)
    }
    expect(CHERRYIN_ALLOWED_HOSTS).toContain(CHERRYIN_DEFAULT_HOST)
  })

  it('keeps legacy .cc working but does not offer it or .dev', () => {
    expect(isCherryInAllowedHost('https://open.cherryin.cc')).toBe(true)
    expect(CHERRYIN_OFFERED_HOSTS).not.toContain('https://open.cherryin.cc')
    expect(isCherryInAllowedHost('https://open.cherryin.dev')).toBe(false)
    expect(isCherryInAllowedHost('https://evil.example')).toBe(false)
  })
})

describe('getCherryInApiHost', () => {
  it('uses the origin stored in the primary endpoint config', () => {
    expect(getCherryInApiHost(providerWithBaseUrl('https://open.cherryin.ai'))).toBe('https://open.cherryin.ai')
    expect(getCherryInApiHost(providerWithBaseUrl('https://open.cherryin.cc'))).toBe('https://open.cherryin.cc')
  })

  it('strips endpoint paths from the stored base URL', () => {
    expect(getCherryInApiHost(providerWithBaseUrl('https://open.cherryin.net/v1'))).toBe('https://open.cherryin.net')
    expect(getCherryInApiHost(providerWithBaseUrl('https://open.cherryin.ai/v1beta/'))).toBe('https://open.cherryin.ai')
  })

  it('resolves a stored port on an official hostname to the canonical host (#29888)', () => {
    // The settings dropdown replaces only the hostname, so switching from a
    // custom gateway can leave a port on the official host. The resolver must
    // still return the host the dropdown displays, not the default.
    expect(getCherryInApiHost(providerWithBaseUrl('https://open.cherryin.ai:8443/v1'))).toBe('https://open.cherryin.ai')
    expect(getCherryInApiHost(providerWithBaseUrl('https://open.cherryin.cc:8443'))).toBe('https://open.cherryin.cc')
  })

  it('resolves an http stored endpoint on an official hostname to the canonical HTTPS host (#29888)', () => {
    // Request Configuration accepts http:// gateway URLs; the dropdown then
    // swaps only the hostname, leaving http://open.cherryin.ai/v1 stored
    // while settings displays .ai. The resolver must follow the displayed
    // host (upgraded to the canonical HTTPS host), not the .net default.
    expect(getCherryInApiHost(providerWithBaseUrl('http://open.cherryin.ai/v1'))).toBe('https://open.cherryin.ai')
    expect(getCherryInApiHost(providerWithBaseUrl('http://open.cherryin.net:8080/v1'))).toBe(
      'https://open.cherryin.net'
    )
    expect(getCherryInApiHost(providerWithBaseUrl('http://open.cherryin.cc'))).toBe('https://open.cherryin.cc')
  })

  it('falls back to the default for missing, invalid or custom hosts', () => {
    expect(getCherryInApiHost(undefined)).toBe(CHERRYIN_DEFAULT_HOST)
    expect(getCherryInApiHost(null)).toBe(CHERRYIN_DEFAULT_HOST)
    expect(getCherryInApiHost(providerWithBaseUrl('not a url'))).toBe(CHERRYIN_DEFAULT_HOST)
    expect(getCherryInApiHost(providerWithBaseUrl('https://express-ent-admin.cherryin.ai'))).toBe(CHERRYIN_DEFAULT_HOST)
    expect(getCherryInApiHost(providerWithBaseUrl('https://open.cherryin.dev'))).toBe(CHERRYIN_DEFAULT_HOST)
    expect(getCherryInApiHost(providerWithBaseUrl('http://gateway.example/v1'))).toBe(CHERRYIN_DEFAULT_HOST)
    expect(getCherryInApiHost(providerWithBaseUrl('ftp://open.cherryin.ai/v1'))).toBe(CHERRYIN_DEFAULT_HOST)
  })
})
