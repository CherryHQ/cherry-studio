import * as path from 'node:path'

import { describe, expect, it, vi } from 'vitest'

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory()
})

const { applyPlatformOverrides, buildResolvedEnv, validateArgs, validateCommand } =
  await import('../mcpPackageManifest')

describe('mcpPackageManifest', () => {
  describe('validateCommand', () => {
    it('should accept simple, absolute, and relative commands with trimmed whitespace', () => {
      expect(validateCommand('node')).toBe('node')
      expect(validateCommand('python')).toBe('python')
      expect(validateCommand('npx')).toBe('npx')
      expect(validateCommand('uvx')).toBe('uvx')
      expect(validateCommand('/usr/bin/node')).toBe('/usr/bin/node')
      expect(validateCommand('C:\\Program Files\\nodejs\\node.exe')).toBe('C:\\Program Files\\nodejs\\node.exe')
      expect(validateCommand('./node_modules/.bin/tsc')).toBe('./node_modules/.bin/tsc')
      expect(validateCommand('.\\scripts\\run.bat')).toBe('.\\scripts\\run.bat')
      expect(validateCommand('  node  ')).toBe('node')
      expect(validateCommand('\tpython\n')).toBe('python')
    })

    it('should reject path traversal, null bytes, empty strings, and non-string input', () => {
      expect(() => validateCommand('../../../bin/sh')).toThrow('path traversal detected')
      expect(() => validateCommand('../../etc/passwd')).toThrow('path traversal detected')
      expect(() => validateCommand('/usr/../../../bin/sh')).toThrow('path traversal detected')
      expect(() => validateCommand('..\\..\\..\\Windows\\System32\\cmd.exe')).toThrow('path traversal detected')
      expect(() => validateCommand('C:\\..\\..\\Windows\\System32\\cmd.exe')).toThrow('path traversal detected')
      expect(() => validateCommand('..')).toThrow('path traversal detected')
      expect(() => validateCommand('../..\\mixed/..\\attack')).toThrow('path traversal detected')
      expect(() => validateCommand('node\x00.exe')).toThrow('null byte detected')
      expect(() => validateCommand('python\0')).toThrow('null byte detected')
      expect(() => validateCommand('')).toThrow('command must be a non-empty string')
      expect(() => validateCommand('   ')).toThrow('command cannot be empty')
      // @ts-expect-error - testing runtime behavior
      expect(() => validateCommand(null)).toThrow('command must be a non-empty string')
      // @ts-expect-error - testing runtime behavior
      expect(() => validateCommand(undefined)).toThrow('command must be a non-empty string')
      // @ts-expect-error - testing runtime behavior
      expect(() => validateCommand(123)).toThrow('command must be a non-empty string')
    })
  })

  describe('validateArgs', () => {
    it('should accept normal arguments, safe paths, and dot names without path separators', () => {
      expect(validateArgs(['--version'])).toEqual(['--version'])
      expect(validateArgs(['-y', '@anthropic/mcp-server'])).toEqual(['-y', '@anthropic/mcp-server'])
      expect(validateArgs(['./src/index.ts', '/absolute/path/file.js'])).toEqual([
        './src/index.ts',
        '/absolute/path/file.js'
      ])
      expect(validateArgs([])).toEqual([])
      expect(validateArgs(['..version', 'test..name'])).toEqual(['..version', 'test..name'])
    })

    it('should reject path traversal, null bytes, non-array inputs, and non-string elements', () => {
      expect(() => validateArgs(['../../../etc/passwd'])).toThrow('path traversal detected')
      expect(() => validateArgs(['--config', '../../secrets.json'])).toThrow('path traversal detected')
      expect(() => validateArgs(['..\\..\\Windows\\System32\\config'])).toThrow('path traversal detected')
      expect(() => validateArgs(['file\x00.txt'])).toThrow('null byte detected')
      expect(() => validateArgs(['--config', 'path\0name'])).toThrow('null byte detected')
      // @ts-expect-error - testing runtime behavior
      expect(() => validateArgs('not an array')).toThrow('must be an array')
      // @ts-expect-error - testing runtime behavior
      expect(() => validateArgs(null)).toThrow('must be an array')
      // @ts-expect-error - testing runtime behavior
      expect(() => validateArgs([123])).toThrow('must be a string')
      // @ts-expect-error - testing runtime behavior
      expect(() => validateArgs(['valid', null])).toThrow('must be a string')
    })
  })

  describe('buildResolvedEnv', () => {
    const extractDir = path.join('/', 'tmp', 'dxt')

    it('substitutes variables without mutating the input map', () => {
      const input = { API_KEY: 'secret', ROOT: '${__dirname}' }
      const result = buildResolvedEnv(input, extractDir)

      expect(result).toEqual({ API_KEY: 'secret', ROOT: extractDir })
      expect(input.ROOT).toBe('${__dirname}')
    })

    it('resolves ${HOME}/${DESKTOP}/${DOCUMENTS}/${DOWNLOADS} via central paths', () => {
      const result = buildResolvedEnv(
        {
          HOME: '${HOME}',
          DESKTOP: '${DESKTOP}',
          DOCUMENTS: '${DOCUMENTS}',
          DOWNLOADS: '${DOWNLOADS}'
        },
        extractDir
      )

      expect(result).toEqual({
        HOME: path.resolve('/mock/sys.home'),
        DESKTOP: path.resolve('/mock/sys.desktop'),
        DOCUMENTS: path.resolve('/mock/sys.documents'),
        DOWNLOADS: path.resolve('/mock/sys.downloads')
      })
    })

    it('rejects null bytes and denylisted process-affecting variables case-insensitively', () => {
      expect(() => buildResolvedEnv({ TOKEN: 'abc\0def' }, extractDir)).toThrow('null byte detected')
      expect(() => buildResolvedEnv({ ['BAD\0KEY']: 'value' }, extractDir)).toThrow('null byte detected')
      expect(() => buildResolvedEnv({ NODE_OPTIONS: '--require ./evil.js' }, extractDir)).toThrow('is not allowed')
      expect(() => buildResolvedEnv({ LD_PRELOAD: '/tmp/evil.so' }, extractDir)).toThrow('is not allowed')
      expect(() => buildResolvedEnv({ DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib' }, extractDir)).toThrow('is not allowed')
      expect(() => buildResolvedEnv({ node_options: '--require ./evil.js' }, extractDir)).toThrow('is not allowed')
      expect(() => buildResolvedEnv({ ld_preload: '/tmp/evil.so' }, extractDir)).toThrow('is not allowed')
      expect(() => buildResolvedEnv({ dyld_insert_libraries: '/tmp/evil.dylib' }, extractDir)).toThrow('is not allowed')
    })
  })

  describe('applyPlatformOverrides', () => {
    it('merges current platform overrides and expands ${__dirname} without mutating input env', () => {
      const extractDir = path.join('/', 'tmp', 'pkg-root')
      const baseEnv = { BASE: '1' }
      const config = {
        command: 'node',
        args: ['${__dirname}/default.js'],
        env: baseEnv,
        platform_overrides: {
          [process.platform]: {
            command: '${__dirname}/bin/server',
            args: ['--root=${__dirname}'],
            env: { PLATFORM: process.platform }
          }
        }
      }

      const resolved = applyPlatformOverrides(config, extractDir)

      expect(resolved).toEqual({
        command: `${extractDir}/bin/server`,
        args: [`--root=${extractDir}`],
        env: { BASE: '1', PLATFORM: process.platform }
      })
      expect(baseEnv).toEqual({ BASE: '1' })
    })
  })
})
