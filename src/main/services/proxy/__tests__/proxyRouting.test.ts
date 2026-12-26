import { describe, expect, it } from 'vitest'

import { normalizeProxyEndpoint } from '../proxyRouting'

describe('proxy endpoint normalization', () => {
  it('normalizes a SOCKS endpoint once in the main process', () => {
    expect(normalizeProxyEndpoint('socks5://user%40name:p%3Ass@proxy.example:1080')).toEqual({
      kind: 'socks',
      version: 5,
      host: 'proxy.example',
      port: 1080,
      userId: 'user@name',
      password: 'p:ss',
      url: 'socks5://user%40name:p%3Ass@proxy.example:1080',
      displayOrigin: 'socks5://proxy.example:1080'
    })
  })

  it('keeps literal percent signs in SOCKS credentials', () => {
    expect(normalizeProxyEndpoint('socks5://us%er:p%ss@proxy.example:1080')).toEqual({
      kind: 'socks',
      version: 5,
      host: 'proxy.example',
      port: 1080,
      userId: 'us%er',
      password: 'p%ss',
      url: 'socks5://us%25er:p%25ss@proxy.example:1080',
      displayOrigin: 'socks5://proxy.example:1080'
    })
  })

  it('encodes literal percent signs in HTTP proxy credentials for downstream decoders', () => {
    expect(normalizeProxyEndpoint('http://us%er:p%ss@proxy.example:8080')).toEqual({
      kind: 'http',
      url: 'http://us%25er:p%25ss@proxy.example:8080',
      displayOrigin: 'http://proxy.example:8080'
    })
  })

  it('preserves literal percent signs alongside URL-normalized characters and default ports', () => {
    expect(normalizeProxyEndpoint('socks5://user:p%ss:@proxy.example:1080')).toEqual({
      kind: 'socks',
      version: 5,
      host: 'proxy.example',
      port: 1080,
      userId: 'user',
      password: 'p%ss:',
      url: 'socks5://user:p%25ss%3A@proxy.example:1080',
      displayOrigin: 'socks5://proxy.example:1080'
    })
    expect(normalizeProxyEndpoint('http://proxy.example:80')).toEqual({
      kind: 'http',
      url: 'http://proxy.example:80',
      displayOrigin: 'http://proxy.example'
    })
  })

  it('keeps invalid UTF-8 escapes literal while decoding valid percent escapes from raw credentials', () => {
    expect(normalizeProxyEndpoint('socks5://user:p%FF:@proxy.example:1080')).toEqual({
      kind: 'socks',
      version: 5,
      host: 'proxy.example',
      port: 1080,
      userId: 'user',
      password: 'p%FF:',
      url: 'socks5://user:p%25FF%3A@proxy.example:1080',
      displayOrigin: 'socks5://proxy.example:1080'
    })
    expect(normalizeProxyEndpoint('socks5://user:p%ss%3A@proxy.example:1080')).toEqual({
      kind: 'socks',
      version: 5,
      host: 'proxy.example',
      port: 1080,
      userId: 'user',
      password: 'p%ss:',
      url: 'socks5://user:p%25ss%3A@proxy.example:1080',
      displayOrigin: 'socks5://proxy.example:1080'
    })
    expect(normalizeProxyEndpoint('http://user:p%é@proxy.example:8080')).toEqual({
      kind: 'http',
      url: 'http://user:p%25%C3%A9@proxy.example:8080',
      displayOrigin: 'http://proxy.example:8080'
    })
  })

  it('rejects a SOCKS endpoint without a port before it leaves the main process', () => {
    expect(() => normalizeProxyEndpoint('socks5://proxy.example')).toThrow('SOCKS proxy URL must include a valid port')
  })
})
