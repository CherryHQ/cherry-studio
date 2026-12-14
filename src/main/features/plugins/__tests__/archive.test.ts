import { describe, expect, it } from 'vitest'

import { validateArchiveUploadPayload } from '../package/archive'

describe('validateArchiveUploadPayload', () => {
  it('accepts allowed plugin archive extensions (.zip, .dxt, .mcpb) and returns a buffer', () => {
    const data = new Uint8Array([1, 2, 3])
    for (const fileName of ['bundle.zip', 'server.dxt', 'server.mcpb', '插件.dxt', 'プラグイン.zip', 'плагин.mcpb']) {
      const buffer = validateArchiveUploadPayload(data, fileName, ['zip', 'dxt', 'mcpb'])
      expect(Buffer.isBuffer(buffer)).toBe(true)
      expect([...buffer]).toEqual([1, 2, 3])
    }
  })

  it('rejects path separators and unsupported characters in uploaded archive file names', () => {
    const data = new Uint8Array([1])
    expect(() => validateArchiveUploadPayload(data, '../server.dxt', ['zip', 'dxt', 'mcpb'])).toThrow('path separators')
    expect(() => validateArchiveUploadPayload(data, 'nested/server.dxt', ['zip', 'dxt', 'mcpb'])).toThrow(
      'path separators'
    )
    expect(() => validateArchiveUploadPayload(data, 'nested\\server.dxt', ['zip', 'dxt', 'mcpb'])).toThrow(
      'path separators'
    )
    expect(() => validateArchiveUploadPayload(data, 'server\0.dxt', ['zip', 'dxt', 'mcpb'])).toThrow('path separators')
    expect(() => validateArchiveUploadPayload(data, 'bad\x01name.zip', ['zip', 'dxt', 'mcpb'])).toThrow(
      'unsupported characters'
    )
    expect(() => validateArchiveUploadPayload(data, 'bad\x7fname.zip', ['zip', 'dxt', 'mcpb'])).toThrow(
      'unsupported characters'
    )
    expect(() => validateArchiveUploadPayload(data, 'bad:name.zip', ['zip', 'dxt', 'mcpb'])).toThrow(
      'unsupported characters'
    )
    expect(() => validateArchiveUploadPayload(data, '  bundle.zip  ', ['zip', 'dxt', 'mcpb'])).toThrow(
      'leading or trailing whitespace'
    )
  })

  it('rejects disallowed extensions, empty names, empty payloads, and oversized uploads', () => {
    expect(() => validateArchiveUploadPayload(new Uint8Array([1]), 'server.tar.gz', ['zip', 'dxt', 'mcpb'])).toThrow(
      'expected a .zip / .dxt / .mcpb'
    )
    expect(() => validateArchiveUploadPayload(new Uint8Array([1]), '', ['zip', 'dxt', 'mcpb'])).toThrow(
      'cannot be empty'
    )
    expect(() => validateArchiveUploadPayload(new Uint8Array(), 'server.dxt', ['zip', 'dxt', 'mcpb'])).toThrow(
      'cannot be empty'
    )
    expect(() => validateArchiveUploadPayload(new Uint8Array(100 * 1024 * 1024 + 1), 'big.dxt', ['dxt'])).toThrow(
      'exceeds the 100 MiB size limit'
    )
  })
})
