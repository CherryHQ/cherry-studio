import os from 'node:os'

import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { validate as isUuid } from 'uuid'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { generateUserAgent, getClientId, getSystemInfo } from '../systemInfo'

describe('getClientId', () => {
  beforeEach(() => {
    MockMainPreferenceServiceUtils.resetMocks()
  })

  it('generates and persists a client ID for a new user', () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('app.user.id', '')

    const clientId = getClientId()

    expect(isUuid(clientId)).toBe(true)
    expect(MockMainPreferenceServiceUtils.getPreferenceValue('app.user.id')).toBe(clientId)
  })

  it.each(['uuid()', 'not-a-uuid'])('replaces an invalid stored client ID: %s', (storedClientId) => {
    MockMainPreferenceServiceUtils.setPreferenceValue('app.user.id', storedClientId)

    const clientId = getClientId()

    expect(isUuid(clientId)).toBe(true)
    expect(clientId).not.toBe(storedClientId)
    expect(MockMainPreferenceServiceUtils.getPreferenceValue('app.user.id')).toBe(clientId)
  })

  it('preserves a valid stored client ID', () => {
    const storedClientId = '91f06c3a-1776-4e98-a76f-18e03e1e6f96'
    MockMainPreferenceServiceUtils.setPreferenceValue('app.user.id', storedClientId)

    expect(getClientId()).toBe(storedClientId)
    expect(MockMainPreferenceServiceUtils.getPreferenceValue('app.user.id')).toBe(storedClientId)
  })
})

describe('getSystemInfo and generateUserAgent', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it.each([
    ['6.1.7601', 'Windows 7'],
    ['6.2.9200', 'Windows 8'],
    ['6.3.9600', 'Windows 8.1'],
    ['10.0.19045', 'Windows 10'],
    ['10.0.22631', 'Windows 11']
  ])('maps Windows release %s to %s in getSystemInfo and User-Agent', (osRelease, expectedOsString) => {
    vi.stubGlobal('process', { ...process, platform: 'win32', arch: 'x64' })
    vi.spyOn(os, 'release').mockReturnValue(osRelease)

    const info = getSystemInfo()
    expect(info.osString).toBe(expectedOsString)
    expect(generateUserAgent()).toContain(`(${expectedOsString}; x86_64)`)
  })
})
