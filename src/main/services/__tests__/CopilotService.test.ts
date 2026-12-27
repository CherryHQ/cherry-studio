import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { decryptStringMock, existsSyncMock, netFetchMock, readFileMock, unlinkMock } = vi.hoisted(() => ({
  decryptStringMock: vi.fn(),
  existsSyncMock: vi.fn(),
  netFetchMock: vi.fn(),
  readFileMock: vi.fn(),
  unlinkMock: vi.fn()
}))

const writeMock = vi.hoisted(() => vi.fn())
vi.mock('@main/utils/file', () => ({ atomicWriteFile: writeMock }))

vi.mock('electron', () => ({
  net: { fetch: netFetchMock },
  safeStorage: {
    decryptString: decryptStringMock,
    encryptString: (value: string) => Buffer.from(value)
  }
}))

vi.mock('fs', () => ({
  default: {
    existsSync: existsSyncMock,
    promises: {
      readFile: readFileMock,
      unlink: unlinkMock
    }
  }
}))

import { application } from '@application'
import { copilotHandlers } from '@main/ipc/handlers/copilot'

import { copilotService } from '../CopilotService'

const GITHUB_DEVICE_CODE_URL = 'https://github.com/login/device/code'
const GITHUB_ACCESS_TOKEN_URL = 'https://github.com/login/oauth/access_token'
const COPILOT_TOKEN_URL = 'https://api.github.com/copilot_internal/v2/token'

const fetchResponse = (body: unknown) => ({
  ok: true,
  status: 200,
  statusText: 'OK',
  json: async () => body
})

const getRequestHeaders = (url: string): Record<string, string> => {
  const call = netFetchMock.mock.calls.find(([requestUrl]) => requestUrl === url)
  if (!call) {
    throw new Error(`No request captured for ${url}`)
  }
  return (call[1] as { headers: Record<string, string> }).headers
}

const countHeaderKeys = (headers: Record<string, string>, name: string): number =>
  Object.keys(headers).filter((headerName) => headerName.toLowerCase() === name.toLowerCase()).length

describe('CopilotService headers', () => {
  beforeEach(() => {
    netFetchMock.mockReset()
    decryptStringMock.mockReset().mockReturnValue('github-access-token')
    existsSyncMock.mockReset().mockReturnValue(false)
    readFileMock.mockReset().mockResolvedValue(Buffer.from('encrypted-token'))
    unlinkMock.mockReset().mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('preserves the device-code JSON contract while merging custom headers without leaks', async () => {
    netFetchMock.mockResolvedValue(
      fetchResponse({
        device_code: 'device-code',
        user_code: 'user-code',
        verification_uri: 'https://github.com/login/device'
      })
    )

    await copilotService.getAuthMessage({
      Accept: 'application/xml',
      'Content-Type': 'text/plain',
      'User-Agent': 'custom-agent',
      'X-Custom': '1'
    })

    const customHeaders = getRequestHeaders(GITHUB_DEVICE_CODE_URL)
    const normalizedCustomHeaders = new Headers(customHeaders)
    expect(normalizedCustomHeaders.get('accept')).toBe('application/json')
    expect(normalizedCustomHeaders.get('content-type')).toBe('application/json')
    expect(normalizedCustomHeaders.get('editor-version')).toBe('Neovim/0.6.1')
    expect(normalizedCustomHeaders.get('user-agent')).toBe('custom-agent')
    expect(normalizedCustomHeaders.get('x-custom')).toBe('1')
    expect(countHeaderKeys(customHeaders, 'accept')).toBe(1)
    expect(countHeaderKeys(customHeaders, 'content-type')).toBe(1)
    expect(countHeaderKeys(customHeaders, 'user-agent')).toBe(1)

    netFetchMock.mockClear()
    await copilotService.getAuthMessage()

    const defaultHeaders = new Headers(getRequestHeaders(GITHUB_DEVICE_CODE_URL))
    expect(defaultHeaders.get('accept')).toBe('application/json')
    expect(defaultHeaders.get('editor-version')).toBe('Neovim/0.6.1')
    expect(defaultHeaders.get('user-agent')).toBe('Visual Studio Code (desktop)')
    expect(defaultHeaders.has('x-custom')).toBe(false)
  })

  it('merges custom headers with access-token polling defaults case-insensitively', async () => {
    vi.useFakeTimers()
    netFetchMock.mockResolvedValue(fetchResponse({ access_token: 'github-access-token' }))

    const tokenPromise = copilotService.getCopilotToken('device-code', {
      'CONTENT-TYPE': 'text/plain',
      'Editor-Version': 'custom-editor'
    })
    await vi.advanceTimersByTimeAsync(1000)

    await expect(tokenPromise).resolves.toEqual({ access_token: 'github-access-token' })
    const requestHeaders = getRequestHeaders(GITHUB_ACCESS_TOKEN_URL)
    const normalizedHeaders = new Headers(requestHeaders)
    expect(normalizedHeaders.get('accept')).toBe('application/json')
    expect(normalizedHeaders.get('content-type')).toBe('application/json')
    expect(normalizedHeaders.get('editor-version')).toBe('custom-editor')
    expect(normalizedHeaders.get('user-agent')).toBe('Visual Studio Code (desktop)')
    expect(countHeaderKeys(requestHeaders, 'content-type')).toBe(1)
    expect(countHeaderKeys(requestHeaders, 'editor-version')).toBe(1)
  })

  it('merges custom headers with Copilot-token defaults and preserves service authorization', async () => {
    netFetchMock.mockResolvedValue(fetchResponse({ token: 'copilot-token' }))

    await expect(
      copilotService.getToken({
        'USER-AGENT': 'custom-agent'
      })
    ).resolves.toEqual({ token: 'copilot-token' })

    const requestHeaders = getRequestHeaders(COPILOT_TOKEN_URL)
    const normalizedHeaders = new Headers(requestHeaders)
    expect(normalizedHeaders.get('accept')).toBe('application/json')
    expect(normalizedHeaders.get('editor-version')).toBe('Neovim/0.6.1')
    expect(normalizedHeaders.get('user-agent')).toBe('custom-agent')
    expect(normalizedHeaders.get('authorization')).toBe('token github-access-token')
    expect(countHeaderKeys(requestHeaders, 'user-agent')).toBe(1)
  })

  it('keeps headers isolated when token requests interleave', async () => {
    vi.useFakeTimers()
    netFetchMock.mockImplementation(async (url: string) =>
      fetchResponse(
        url === GITHUB_ACCESS_TOKEN_URL ? { access_token: 'github-access-token' } : { token: 'copilot-token' }
      )
    )

    const pollingPromise = copilotService.getCopilotToken('device-code', {
      'X-Request': 'polling'
    })
    const copilotTokenPromise = copilotService.getToken({
      'X-Request': 'copilot-token'
    })

    await expect(copilotTokenPromise).resolves.toEqual({ token: 'copilot-token' })
    await vi.advanceTimersByTimeAsync(1000)
    await expect(pollingPromise).resolves.toEqual({ access_token: 'github-access-token' })

    expect(new Headers(getRequestHeaders(COPILOT_TOKEN_URL)).get('x-request')).toBe('copilot-token')
    expect(new Headers(getRequestHeaders(GITHUB_ACCESS_TOKEN_URL)).get('x-request')).toBe('polling')
  })

  it('backs off polling interval on slow_down responses with or without an explicit interval', async () => {
    vi.useFakeTimers()
    netFetchMock
      .mockResolvedValueOnce(fetchResponse({ error: 'slow_down', interval: 10 }))
      .mockResolvedValueOnce(fetchResponse({ error: 'slow_down' }))
      .mockResolvedValueOnce(fetchResponse({ access_token: 'gho_after_slowdown' }))

    const tokenPromise = copilotService.getCopilotToken('device-code')
    const settled = tokenPromise.catch((err) => err)

    await vi.advanceTimersByTimeAsync(1000)
    expect(netFetchMock).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(9999)
    expect(netFetchMock).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1)
    expect(netFetchMock).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(14999)
    expect(netFetchMock).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(1)
    expect(netFetchMock).toHaveBeenCalledTimes(3)

    await expect(settled).resolves.toEqual({ access_token: 'gho_after_slowdown' })
  })

  it('preserves a long slow_down interval after a transient HTTP failure', async () => {
    vi.useFakeTimers()
    netFetchMock
      .mockResolvedValueOnce(fetchResponse({ error: 'slow_down', interval: 20 }))
      .mockResolvedValueOnce({ ok: false, status: 503, statusText: 'Service Unavailable' })
      .mockResolvedValueOnce(fetchResponse({ access_token: 'synthetic-token' }))

    const result = copilotService.getCopilotToken('device-code')
    await vi.advanceTimersByTimeAsync(21000)
    expect(netFetchMock).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(19999)
    expect(netFetchMock).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    await expect(result).resolves.toEqual({ access_token: 'synthetic-token' })
  })

  it('aborts polling immediately on terminal GitHub OAuth device-flow errors', async () => {
    vi.useFakeTimers()
    netFetchMock.mockResolvedValueOnce(
      fetchResponse({
        error: 'access_denied',
        error_description: 'The user has denied your application access.'
      })
    )

    const deniedPromise = copilotService.getCopilotToken('device-code')
    const deniedExpectation = expect(deniedPromise).rejects.toThrow(/denied|access_denied/i)
    await vi.advanceTimersByTimeAsync(1000)
    await deniedExpectation
    expect(netFetchMock).toHaveBeenCalledTimes(1)

    netFetchMock.mockReset()
    netFetchMock.mockResolvedValueOnce(fetchResponse({ error: 'expired_token' }))

    const expiredPromise = copilotService.getCopilotToken('device-code')
    const expiredExpectation = expect(expiredPromise).rejects.toThrow(/expired_token/i)
    await vi.advanceTimersByTimeAsync(1000)
    await expiredExpectation
    expect(netFetchMock).toHaveBeenCalledTimes(1)
  })

  it('rejects non-ENOENT errors during logout while ignoring ENOENT', async () => {
    const eacces = Object.assign(new Error('permission denied'), { code: 'EACCES' })
    unlinkMock.mockRejectedValueOnce(eacces)

    await expect(copilotService.logout()).rejects.toThrow()

    const enoent = Object.assign(new Error('no such file'), { code: 'ENOENT' })
    unlinkMock.mockResolvedValueOnce(undefined)
    unlinkMock.mockRejectedValueOnce(enoent)

    await expect(copilotService.logout()).resolves.toBeUndefined()
  })

  it.each(['EPERM', 'EACCES'])('blocks fallback to a different account after %s until recovery', async (code) => {
    const ctx = { senderId: 'w1' }
    const refresh = () => copilotHandlers['copilot.get_token']({}, ctx)
    const logout = () => copilotHandlers['copilot.logout'](undefined, ctx)
    await logout()
    const canonicalPath = application.getPath('feature.copilot.token_file')
    let legacyExists = true
    let canonical: Buffer = Buffer.from('other-account')
    existsSyncMock.mockImplementation((file: string) => !file.endsWith('.copilot_token') || legacyExists)
    readFileMock.mockImplementation(async (file: string) =>
      file !== canonicalPath ? Buffer.from('active-account') : canonical
    )
    decryptStringMock.mockImplementation((value: Buffer) => value.toString())
    netFetchMock.mockResolvedValue(fetchResponse({ token: 'synthetic-token' }))
    await refresh()
    expect(getRequestHeaders(COPILOT_TOKEN_URL).authorization).toBe('token active-account')
    netFetchMock.mockClear()

    const denied = Object.assign(new Error('permission denied'), { code })
    unlinkMock.mockImplementation(async (file: string) => {
      if (file === canonicalPath) throw denied
      legacyExists = false
    })
    await expect(logout()).rejects.toMatchObject({ cause: denied })
    await expect(refresh()).rejects.toThrow()
    expect(netFetchMock).not.toHaveBeenCalled()

    if (code === 'EPERM') {
      unlinkMock.mockResolvedValue(undefined)
      await logout()
      readFileMock.mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'ENOENT' }))
      await expect(refresh()).rejects.toThrow()
      expect(readFileMock).toHaveBeenLastCalledWith(canonicalPath)
    } else {
      writeMock.mockRejectedValueOnce(denied)
      await expect(copilotHandlers['copilot.save_copilot_token']({ accessToken: 'failed-save' }, ctx)).rejects.toThrow()
      await expect(refresh()).rejects.toThrow()
      expect(netFetchMock).not.toHaveBeenCalled()
    }
    writeMock.mockImplementation(async (_file: string, value: Buffer) => {
      canonical = value
    })
    await copilotHandlers['copilot.save_copilot_token']({ accessToken: 'new-account' }, ctx)
    await refresh()
    expect(getRequestHeaders(COPILOT_TOKEN_URL).authorization).toBe('token new-account')
  })

  it('re-resolves tokenFilePath after logout removes a legacy token file', async () => {
    // First clear any cached path from earlier tests via logout
    await copilotService.logout()

    // Simulate legacy token file present under app.userdata
    existsSyncMock.mockReturnValue(true)
    netFetchMock.mockResolvedValue(fetchResponse({ token: 'copilot-token' }))

    await copilotService.getToken()
    const legacyPath = readFileMock.mock.calls.at(-1)?.[0] as string
    expect(legacyPath).toBeTruthy()

    unlinkMock.mockClear()
    await copilotService.logout()
    existsSyncMock.mockReturnValue(false)

    await copilotService.getToken()
    const currentPath = readFileMock.mock.calls.at(-1)?.[0] as string
    expect(currentPath).toBeTruthy()
    expect(currentPath).not.toBe(legacyPath)
    expect(unlinkMock).toHaveBeenCalledWith(legacyPath)
    expect(unlinkMock).toHaveBeenCalledWith(currentPath)
  })
})
