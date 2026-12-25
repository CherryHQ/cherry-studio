import { afterEach, describe, expect, it, vi } from 'vitest'

async function loadCloudOrigin(regionOrigins: string | undefined) {
  vi.stubEnv('MAIN_VITE_CHERRY_CLOUD_API_ORIGIN', '')
  vi.stubEnv('MAIN_VITE_CHERRY_CLOUD_REGION_ORIGINS', regionOrigins)
  vi.resetModules()
  return import('../cloudOrigin')
}

describe('cloudOrigin', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.resetModules()
  })

  it.each([undefined, '', '   '])('keeps the official origins when the region origins are %j', async (value) => {
    const { CLOUD_API_ORIGINS, getAccountEdition } = await loadCloudOrigin(value)

    expect(CLOUD_API_ORIGINS).toEqual({ cn: 'https://cloud.cherryai.com.cn', global: 'https://cloud.cherryai.com' })
    expect(getAccountEdition('https://cloud.cherryai.com.cn')).toBe('cn')
    expect(getAccountEdition('https://cloud.cherryai.com')).toBe('global')
  })

  it('reads the region origins from the build', async () => {
    const { CLOUD_API_ORIGINS, getAccountEdition, getTrustedStoredCloudOrigin } = await loadCloudOrigin(
      ' cn = https://cn.example.test:8443/ , global=https://global.example.test/api '
    )

    expect(CLOUD_API_ORIGINS).toEqual({ cn: 'https://cn.example.test:8443', global: 'https://global.example.test' })
    expect(getAccountEdition('https://cn.example.test:8443')).toBe('cn')
    expect(getAccountEdition('https://global.example.test')).toBe('global')
    expect(getTrustedStoredCloudOrigin('https://cn.example.test:8443')).toBe('https://cn.example.test:8443')
    expect(getTrustedStoredCloudOrigin('https://cloud.cherryai.com')).toBeUndefined()
  })

  it.each([
    'cn=https://cn.example.test',
    'global=https://global.example.test',
    'cn=,global=https://global.example.test'
  ])('refuses region origins without both regions: %s', async (value) => {
    await expect(loadCloudOrigin(value)).rejects.toThrow()
  })
})
