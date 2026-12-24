import { beforeEach, describe, expect, it, vi } from 'vitest'

const { loggerMock, openSettingsInMainWindowMock } = vi.hoisted(() => {
  const openSettingsInMainWindowMock = vi.fn()
  const loggerMock = {
    debug: vi.fn(),
    error: vi.fn()
  }
  return { loggerMock, openSettingsInMainWindowMock }
})

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => loggerMock
  }
}))

vi.mock('@main/services/mainWindowNavigation', () => ({
  openSettingsInMainWindow: openSettingsInMainWindowMock
}))

import { handleProvidersProtocolUrl, parseProvidersImportData } from '../providersImport'

const toUrlSafeBase64 = (value: unknown) =>
  Buffer.from(JSON.stringify(value), 'utf-8').toString('base64').replaceAll('+', '_').replaceAll('/', '-')

describe('providersImport protocol handler', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('opens provider settings with decoded provider import data', async () => {
    const config = {
      id: 'custom-openai',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-test',
      name: 'Custom OpenAI',
      type: 'openai'
    }
    const data = toUrlSafeBase64(config)

    await handleProvidersProtocolUrl(new URL(`cherrystudio://providers/api-keys?v=1&data=${data}`))

    expect(openSettingsInMainWindowMock).toHaveBeenCalledWith(
      `/settings/provider?addProviderData=${encodeURIComponent(JSON.stringify(config))}`
    )
  })

  it('does not open settings when provider import data is invalid', async () => {
    await handleProvidersProtocolUrl(new URL('cherrystudio://providers/api-keys?v=1&data=not-json'))

    expect(openSettingsInMainWindowMock).not.toHaveBeenCalled()
  })

  it('preserves standard base64 plus and slash characters through URL parsing', async () => {
    const config = { id: 'custom-openai', apiKey: 'sk-1919-Ͽ' }
    const data = Buffer.from(JSON.stringify(config), 'utf-8').toString('base64')

    expect(data).toContain('+')
    expect(data).toContain('/')

    await handleProvidersProtocolUrl(new URL(`cherrystudio://providers/api-keys?v=1&data=${data}`))

    expect(openSettingsInMainWindowMock).toHaveBeenCalledWith(
      `/settings/provider?addProviderData=${encodeURIComponent(JSON.stringify(config))}`
    )
  })

  it('parses wrapped legacy provider import payloads', () => {
    const payload = Buffer.from("({'id':'custom-openai'})", 'utf-8').toString('base64')

    expect(parseProvidersImportData(payload)).toBe(JSON.stringify({ id: 'custom-openai' }))
  })

  it('preserves standard JSON string values with apostrophes and parentheses', () => {
    const config = {
      id: 'custom-openai',
      name: "Bob's OpenAI (EU)"
    }
    const payload = Buffer.from(JSON.stringify(config), 'utf-8').toString('base64')

    expect(parseProvidersImportData(payload)).toBe(JSON.stringify(config))
  })

  it('decodes standard RFC 4648 base64url payloads containing hyphen and underscore', async () => {
    const config = { id: 'custom-openai', apiKey: 'sk-1919-Ͽ' }
    const data = Buffer.from(JSON.stringify(config), 'utf-8').toString('base64url')

    expect(data).toContain('-')
    expect(data).toContain('_')

    await handleProvidersProtocolUrl(new URL(`cherrystudio://providers/api-keys?v=1&data=${data}`))

    expect(openSettingsInMainWindowMock).toHaveBeenCalledWith(
      `/settings/provider?addProviderData=${encodeURIComponent(JSON.stringify(config))}`
    )
  })

  it.each(['base64url', 'legacy'])('preserves the exact endpoint in explicitly marked %s links', async (encoding) => {
    const config = { id: 'custom-openai', baseUrl: 'https://api.example.com/v1?region=eu', apiKey: 'sk-testx' }
    const base64 = Buffer.from(JSON.stringify(config), 'utf-8').toString('base64')
    expect(base64).toContain('/')
    expect(base64).toMatch(/=$/)
    const data =
      encoding === 'base64url'
        ? base64.replaceAll('+', '-').replaceAll('/', '_')
        : base64.replaceAll('+', '_').replaceAll('/', '-')

    for (const payload of [data, data.replace(/=+$/, '')]) {
      await handleProvidersProtocolUrl(
        new URL(`cherrystudio://providers/api-keys?v=1&encoding=${encoding}&data=${payload}`)
      )
    }

    expect(openSettingsInMainWindowMock).toHaveBeenCalledTimes(2)
    expect(openSettingsInMainWindowMock).toHaveBeenNthCalledWith(
      1,
      `/settings/provider?addProviderData=${encodeURIComponent(JSON.stringify(config))}`
    )
    expect(openSettingsInMainWindowMock).toHaveBeenNthCalledWith(
      2,
      `/settings/provider?addProviderData=${encodeURIComponent(JSON.stringify(config))}`
    )
  })

  it('rejects ambiguous unmarked links rather than guessing based on padding', async () => {
    const config = { id: 'custom-openai', baseUrl: 'https://api.example.com/v1?region=eu', apiKey: 'sk-testx' }
    const base64 = Buffer.from(JSON.stringify(config), 'utf-8').toString('base64')
    const legacy = base64.replaceAll('+', '_').replaceAll('/', '-')
    const rfc = base64.replaceAll('+', '-').replaceAll('/', '_')
    for (const data of [legacy, rfc, legacy.replace(/=+$/, ''), rfc.replace(/=+$/, '')]) {
      await handleProvidersProtocolUrl(new URL(`cherrystudio://providers/api-keys?v=1&data=${data}`))
    }
    expect(openSettingsInMainWindowMock).not.toHaveBeenCalled()
    expect(loggerMock.error).toHaveBeenCalledWith(
      'Ambiguous provider import encoding; specify encoding=base64url or encoding=legacy'
    )
  })

  it('rejects unknown or mismatched explicit encodings', async () => {
    const data = Buffer.from(JSON.stringify({ id: 'custom-openai', apiKey: 'sk-1919-Ͽ' })).toString('base64')
    for (const encoding of ['unknown', 'base64url', 'legacy']) {
      await handleProvidersProtocolUrl(
        new URL(`cherrystudio://providers/api-keys?v=1&encoding=${encoding}&data=${data}`)
      )
    }
    expect(openSettingsInMainWindowMock).not.toHaveBeenCalled()
  })

  it('rejects non-object JSON payloads such as null, arrays, and primitives', async () => {
    for (const invalid of [null, [], 123, 'hello', true]) {
      const payload = Buffer.from(JSON.stringify(invalid), 'utf-8').toString('base64')
      expect(parseProvidersImportData(payload)).toBeNull()
    }

    const nullPayload = Buffer.from('null', 'utf-8').toString('base64')
    await handleProvidersProtocolUrl(new URL(`cherrystudio://providers/api-keys?v=1&data=${nullPayload}`))

    expect(openSettingsInMainWindowMock).not.toHaveBeenCalled()
  })

  it('does not log plaintext API keys or raw query payloads', async () => {
    const config = { id: 'custom-openai', apiKey: 'sk-super-secret-key' }
    const data = toUrlSafeBase64(config)

    await handleProvidersProtocolUrl(new URL(`cherrystudio://providers/api-keys?v=1&data=${data}`))
    expect(JSON.stringify(loggerMock.debug.mock.calls)).not.toContain('sk-super-secret-key')

    await handleProvidersProtocolUrl(new URL('cherrystudio://providers/unknown?data=secret-query-token'))
    expect(JSON.stringify(loggerMock.error.mock.calls)).not.toContain('secret-query-token')
  })
})
