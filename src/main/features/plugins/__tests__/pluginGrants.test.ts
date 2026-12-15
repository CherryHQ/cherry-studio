import { describe, expect, it } from 'vitest'

import { computeRequestedGrants, diffPluginGrants, parseStoredPluginGrants } from '../pluginGrants'

describe('pluginGrants main helpers', () => {
  it('parses stored grants resiliently on deprecated leaves and fails closed on corrupted shapes', () => {
    const validWithDeprecated = parseStoredPluginGrants({
      schemaVersion: 1,
      permissions: ['cap.cache.get', 'cap.deprecated.old', 'cap.storage.kv.set'],
      networkHosts: ['API.Example.COM', '127.0.0.1'],
      grantedVersion: '1.0.0'
    })
    expect(validWithDeprecated).toEqual({
      grants: {
        schemaVersion: 1,
        permissions: ['cap.cache.get', 'cap.storage.kv.set'],
        networkHosts: ['api.example.com'],
        grantedVersion: '1.0.0'
      },
      droppedPermissions: ['cap.deprecated.old'],
      invalid: false
    })

    expect(parseStoredPluginGrants({ schemaVersion: 99, permissions: [] })).toEqual({
      grants: null,
      droppedPermissions: [],
      invalid: true
    })
    expect(parseStoredPluginGrants('corrupted-json')).toEqual({
      grants: null,
      droppedPermissions: [],
      invalid: true
    })
  })

  it('computes defaults and diffs requested vs granted permissions', () => {
    const noNet = computeRequestedGrants({ networkHosts: [] })
    expect(noNet.permissions).not.toContain('cap.network.fetch')

    const withNet = computeRequestedGrants({ networkHosts: ['api.example.com'] })
    expect(withNet.permissions).toContain('cap.network.fetch')
    expect(withNet.permissions).toContain('cap.network.stream')

    const diff = diffPluginGrants(
      { permissions: ['cap.cache.get', 'cap.network.fetch'], networkHosts: ['api.example.com', 'cdn.example.com'] },
      {
        schemaVersion: 1,
        permissions: ['cap.cache.get'],
        networkHosts: ['api.example.com'],
        grantedVersion: '1.0.0'
      }
    )
    expect(diff).toEqual({
      grantedPermissions: ['cap.cache.get'],
      pendingPermissions: ['cap.network.fetch'],
      grantedNetworkHosts: ['api.example.com'],
      pendingNetworkHosts: ['cdn.example.com'],
      grantedVersion: '1.0.0'
    })
  })
})
