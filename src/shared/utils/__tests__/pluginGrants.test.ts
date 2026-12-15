import { describe, expect, it } from 'vitest'

import { isExactPublicHostname, pluginApprovedHostSchema, pluginGrantsSnapshotSchema } from '../pluginGrants'

describe('pluginGrants shared helpers', () => {
  it('validates exact public hostnames and rejects IPs, wildcards, and localhost', () => {
    expect(isExactPublicHostname('api.example.com')).toBe(true)
    expect(isExactPublicHostname('sub.domain-1.example.co.uk')).toBe(true)

    for (const bad of [
      '',
      'localhost',
      'intranet',
      '127.0.0.1',
      '192.168.1.1',
      '0177.0.0.1',
      '[::1]',
      '*.example.com',
      'https://api.example.com',
      'api.example.com:443',
      'api.example.com.'
    ]) {
      expect(isExactPublicHostname(bad), bad).toBe(false)
      expect(pluginApprovedHostSchema.safeParse(bad).success, bad).toBe(false)
    }
  })

  it('normalizes approved hostnames and validates strict snapshot payloads', () => {
    expect(pluginApprovedHostSchema.parse('  API.Example.COM ')).toBe('api.example.com')
    expect(
      pluginGrantsSnapshotSchema.parse({
        schemaVersion: 1,
        permissions: ['cap.cache.get'],
        networkHosts: ['API.Example.COM'],
        grantedVersion: '1.0.0'
      })
    ).toEqual({
      schemaVersion: 1,
      permissions: ['cap.cache.get'],
      networkHosts: ['api.example.com'],
      grantedVersion: '1.0.0'
    })
  })
})
