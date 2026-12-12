import type dns from 'node:dns'

import { describe, expect, it } from 'vitest'

import { PluginError } from '@cherrystudio/plugin-sdk'

import {
  createSafeDnsLookup,
  filterResponseHeaders,
  FORBIDDEN_REQUEST_HEADERS,
  isAllowedDestination,
  isAllowedHttpMethod,
  isAllowedManifestUrl,
  isBlockedIpAddress,
  isIpAllowedForProfile,
  type NetworkDestinationGrant,
  validateHttpMethod,
  validateRequestHeaders
} from '../pure/networkPolicy'

describe('networkPolicy', () => {
  describe('isAllowedManifestUrl and isAllowedDestination', () => {
    it('allows only exact https default-port non-IP hostnames for manifest grants', () => {
      const hosts = ['api.example.com']
      expect(isAllowedManifestUrl('https://api.example.com/v1/chat', hosts)).toBe(true)
      expect(isAllowedManifestUrl('https://api.example.com:443/v1/chat', hosts)).toBe(true)

      expect(isAllowedManifestUrl('http://api.example.com/v1/chat', hosts)).toBe(false)
      expect(isAllowedManifestUrl('https://api.example.com:8443/v1/chat', hosts)).toBe(false)
      expect(isAllowedManifestUrl('https://sub.api.example.com/v1/chat', hosts)).toBe(false)
      expect(isAllowedManifestUrl('https://user:pass@api.example.com/v1/chat', hosts)).toBe(false)
      expect(isAllowedManifestUrl('https://127.0.0.1/v1', ['127.0.0.1'])).toBe(false)
      expect(isAllowedManifestUrl('https://[::1]/v1', ['[::1]', '::1'])).toBe(false)
      expect(isAllowedManifestUrl('https://2130706433/v1', ['127.0.0.1'])).toBe(false)
    })

    it('allows exact connection-origin grants (including private/loopback) while blocking internal loopback ports', () => {
      const grants: NetworkDestinationGrant[] = [
        { kind: 'manifest-host', host: 'api.example.com' },
        { kind: 'connection-origin', origin: 'http://127.0.0.1:11434', connectionId: 'ollama' },
        { kind: 'connection-origin', origin: 'http://127.0.0.1:45678', connectionId: 'bad-internal' },
        { kind: 'connection-origin', origin: 'https://192.168.1.50:8443', connectionId: 'lan-llm' }
      ]
      const internalPorts = [45678, 54321]

      expect(isAllowedDestination('https://api.example.com/models', grants, internalPorts)).toBe(true)
      expect(isAllowedDestination('http://127.0.0.1:11434/api/tags', grants, internalPorts)).toBe(true)
      expect(isAllowedDestination('https://192.168.1.50:8443/v1/chat', grants, internalPorts)).toBe(true)

      // Different port or scheme on connection-origin must be denied
      expect(isAllowedDestination('http://127.0.0.1:11435/api/tags', grants, internalPorts)).toBe(false)
      expect(isAllowedDestination('https://127.0.0.1:11434/api/tags', grants, internalPorts)).toBe(false)
      // Internal loopback port denylist overrides connection-origin grant
      expect(isAllowedDestination('http://127.0.0.1:45678/oauth/callback', grants, internalPorts)).toBe(false)
    })
  })

  describe('HTTP method & header validation', () => {
    it('allows standard methods including OPTIONS and rejects TRACE/TRACK/CONNECT', () => {
      for (const method of ['get', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'PROPFIND']) {
        expect(isAllowedHttpMethod(method)).toBe(true)
        expect(validateHttpMethod(method)).toBe(method.toUpperCase())
      }

      for (const forbidden of ['TRACE', 'trace', 'TRACK', 'CONNECT', 'GET / HTTP/1.1', '']) {
        expect(isAllowedHttpMethod(forbidden)).toBe(false)
        expect(() => validateHttpMethod(forbidden)).toThrow(PluginError)
      }
    })

    it('rejects FORBIDDEN_REQUEST_HEADERS and strips set-cookie, proxy-*, and hop-by-hop response headers', () => {
      expect(FORBIDDEN_REQUEST_HEADERS.has('host')).toBe(true)
      expect(FORBIDDEN_REQUEST_HEADERS.has('cookie')).toBe(true)

      expect(validateRequestHeaders({ 'X-Custom': 'ok', Accept: 'application/json' })).toEqual({
        'x-custom': 'ok',
        accept: 'application/json'
      })

      for (const header of [
        'Host',
        'Connection',
        'Content-Length',
        'Transfer-Encoding',
        'Upgrade',
        'Origin',
        'Referer',
        'Cookie',
        'Proxy-Authorization'
      ]) {
        expect(() => validateRequestHeaders({ [header]: 'val' })).toThrow(PluginError)
      }
      expect(() => validateRequestHeaders({ 'X-Test': 'line1\r\nEvil: 1' })).toThrow(PluginError)

      const filtered = filterResponseHeaders(
        new Headers([
          ['content-type', 'application/json'],
          ['x-request-id', 'req-1'],
          ['x-hop-secret', 'drop-via-connection'],
          ['x-another-hop', 'drop-too'],
          ['set-cookie', 'sid=secret'],
          ['set-cookie2', 'sid2=secret'],
          ['proxy-authenticate', 'Basic'],
          ['connection', 'keep-alive, X-Hop-Secret, x-another-hop'],
          ['transfer-encoding', 'chunked'],
          ['upgrade', 'websocket']
        ])
      )
      expect(filtered).toEqual({
        'content-type': 'application/json',
        'x-request-id': 'req-1'
      })

      expect(isIpAllowedForProfile('127.0.0.1', { allowPrivateIp: true })).toBe(false)
      expect(isIpAllowedForProfile('169.254.169.254', { allowPrivateIp: true })).toBe(false)
      expect(isIpAllowedForProfile('192.168.1.10', { allowPrivateIp: true })).toBe(true)
      expect(isIpAllowedForProfile('127.0.0.1', { allowLoopbackHost: true, allowPrivateIp: true })).toBe(true)
    })
  })

  describe('isBlockedIpAddress and createSafeDnsLookup', () => {
    it('blocks private/loopback/link-local/metadata/IPv4-mapped/NAT64/6to4/Teredo while exempting 198.18.0.0/15', () => {
      const blocked = [
        '127.0.0.1',
        '10.0.0.1',
        '172.16.0.1',
        '192.168.1.1',
        '100.64.0.1',
        '169.254.169.254',
        '0.0.0.0',
        '224.0.0.1',
        '::1',
        '::',
        'fc00::1',
        'fe80::1',
        '::ffff:127.0.0.1',
        '::ffff:169.254.169.254',
        '64:ff9b::8.8.8.8',
        '2002:0a00:0001::1',
        '2001::1',
        'not-an-ip'
      ]
      for (const ip of blocked) {
        expect(isBlockedIpAddress(ip), ip).toBe(true)
      }

      const allowed = [
        '8.8.8.8',
        '1.1.1.1',
        '198.18.0.1',
        '198.19.255.254',
        '::ffff:198.18.0.1',
        '2606:4700:4700::1111'
      ]
      for (const ip of allowed) {
        expect(isBlockedIpAddress(ip), ip).toBe(false)
      }
    })

    it('enforces safe DNS lookup across single and all-address lookups with configurable connection allowances', async () => {
      const fakeLookup = (results: dns.LookupAddress[]): typeof dns.lookup =>
        ((
          _host: string,
          opts: dns.LookupOptions,
          cb: (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void
        ) => {
          if (opts.all) cb(null, results)
          else cb(null, results[0].address, results[0].family)
        }) as unknown as typeof dns.lookup

      const strictLookup = createSafeDnsLookup({
        lookupFn: fakeLookup([
          { address: '93.184.216.34', family: 4 },
          { address: '127.0.0.1', family: 4 }
        ])
      })

      await new Promise<void>((resolve) => {
        strictLookup('rebind.example', { all: true }, (err) => {
          expect(err).toBeInstanceOf(PluginError)
          resolve()
        })
      })

      const fakeIpLookup = createSafeDnsLookup({
        lookupFn: fakeLookup([{ address: '198.18.0.42', family: 4 }])
      })
      await new Promise<void>((resolve, reject) => {
        fakeIpLookup('tun.example', { all: true }, (err, addrs) => {
          if (err) return reject(err)
          expect(addrs).toEqual([{ address: '198.18.0.42', family: 4 }])
          resolve()
        })
      })

      const lanLookup = createSafeDnsLookup({
        allowPrivateIp: true,
        allowLoopbackHost: false,
        lookupFn: fakeLookup([{ address: '192.168.1.25', family: 4 }])
      })
      await new Promise<void>((resolve, reject) => {
        lanLookup('nas.local', {}, (err, addr, family) => {
          if (err) return reject(err)
          expect(addr).toBe('192.168.1.25')
          expect(family).toBe(4)
          resolve()
        })
      })

      const metadataUnderPrivateLookup = createSafeDnsLookup({
        allowPrivateIp: true,
        allowLoopbackHost: true,
        lookupFn: fakeLookup([{ address: '169.254.169.254', family: 4 }])
      })
      await new Promise<void>((resolve) => {
        metadataUnderPrivateLookup('metadata.local', {}, (err) => {
          expect(err).toBeInstanceOf(PluginError)
          resolve()
        })
      })
    })
  })
})
