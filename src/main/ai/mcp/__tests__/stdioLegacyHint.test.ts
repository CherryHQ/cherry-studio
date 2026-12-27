import { ProtocolError, SdkError, SdkErrorCode } from '@modelcontextprotocol/client'
import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'

import { connectWithStdioHint } from '../stdioLegacyHint'

const legacy = { connection: { era: 'legacy' as const } }
const modern = { connection: { era: 'modern' as const } }
const key = 'mcp.stdio.legacy_hints'

describe('legacy stdio discovery', () => {
  const connect = vi.fn<(usePrior: boolean) => Promise<typeof legacy | typeof modern>>()
  const open = (config = 'first launch', version = '1', signal = new AbortController().signal) =>
    connectWithStdioHint('test', config, version, signal, connect)

  beforeEach(() => {
    MockMainCacheServiceUtils.resetMocks()
    connect.mockReset().mockResolvedValue(legacy)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('does not extend a discovery verdict when an upgraded server still accepts initialize', async () => {
    vi.useFakeTimers()
    const now = Date.now()
    await open()
    vi.setSystemTime(now + 23 * 3600000)
    await open()
    vi.setSystemTime(now + 24 * 3600000)
    connect.mockResolvedValue(modern)
    await open()
    await open()
    expect(connect.mock.calls).toEqual([[false], [true], [false], [false]])
  })

  it('drops old hints on config changes, app updates and clock rollback', async () => {
    vi.useFakeTimers()
    await open()
    expect(JSON.stringify(application.get('CacheService').getPersist(key))).not.toContain('first launch')
    await open('updated')
    await open('updated', '2')
    vi.setSystemTime(Date.now() - 10000)
    await open('updated', '2')
    expect(connect.mock.calls).toEqual([[false], [false], [false], [false]])
  })

  it('retries a rejected initialize once in auto mode, then respects the new era', async () => {
    await open()
    connect.mockRejectedValueOnce(new ProtocolError(-32601, 'initialize not supported')).mockResolvedValue(modern)
    await expect(open()).resolves.toEqual(modern)
    await open()
    expect(connect.mock.calls).toEqual([[false], [true], [false], [false]])
  })

  it('does not loop or retain a failed prior when automatic discovery also fails', async () => {
    await open()
    const error = new SdkError(SdkErrorCode.ConnectionClosed, 'closed')
    connect.mockRejectedValueOnce(new ProtocolError(-32601, 'initialize not supported')).mockRejectedValue(error)
    await expect(open()).rejects.toBe(error)
    connect.mockResolvedValue(legacy)
    await open()
    expect(connect.mock.calls).toEqual([[false], [true], [false], [false]])
  })

  it.each([
    new Error('launch failed'),
    new Error("Server's protocol version is not supported: 2026-07-28"),
    new SdkError(SdkErrorCode.ConnectionClosed, 'closed'),
    new SdkError(SdkErrorCode.RequestTimeout, 'timed out')
  ])('does not retry %s', async (error) => {
    await open()
    connect.mockRejectedValueOnce(error)
    await expect(open()).rejects.toBe(error)
    await open()
    expect(connect.mock.calls).toEqual([[false], [true], [false]])
  })

  it('bounds stored hints and prunes expired records', async () => {
    const cache = application.get('CacheService')
    const now = Date.now()
    cache.setPersist(
      key,
      Object.fromEntries(
        Array.from({ length: 129 }, (_, i) => ['item' + i, { fingerprint: 'test', checkedAt: i === 0 ? 0 : now - i }])
      )
    )
    await open()
    const saved = cache.getPersist(key)
    expect(Object.keys(saved)).toHaveLength(128)
    expect(saved.item0).toBeUndefined()
    expect(saved.item128).toBeUndefined()
    expect(saved.test).toBeDefined()
  })

  it('does not open a new transport after cancellation or learn from a late success', async () => {
    const controller = new AbortController()
    connect.mockImplementationOnce(async () => {
      controller.abort()
      return legacy
    })
    await open(undefined, undefined, controller.signal)
    await open()
    const abort = new AbortController()
    connect.mockImplementationOnce(async () => {
      abort.abort()
      throw new ProtocolError(-32601, 'closed')
    })
    await expect(open(undefined, undefined, abort.signal)).rejects.toThrow('closed')
    expect(connect.mock.calls).toEqual([[false], [false], [true]])
  })
})
