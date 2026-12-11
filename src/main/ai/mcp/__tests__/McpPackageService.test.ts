import fs from 'fs'
import os from 'os'
import path from 'path'

import JSZip from 'jszip'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory()
})

const { application } = await import('@application')

const {
  buildResolvedEnv,
  ensurePathWithin,
  McpPackageService,
  validateArgs,
  validateCommand,
  validatePackageUploadPayload
} = await import('../McpPackageService')

describe('ensurePathWithin', () => {
  // Use path.join to construct cross-platform compatible paths
  const baseDir = path.join('/', 'home', 'user', 'mcp')

  describe('path traversal prevention', () => {
    it('should reject paths that escape base directory', () => {
      expect(() => ensurePathWithin(baseDir, path.join('/', 'home', 'user', 'mcp', '..', '..', '..', 'etc'))).toThrow(
        'Path traversal detected'
      )
      expect(() => ensurePathWithin(baseDir, '/etc/passwd')).toThrow('Path traversal detected')
      expect(() => ensurePathWithin(baseDir, '/home/user')).toThrow('Path traversal detected')
    })

    it('should reject subdirectories', () => {
      expect(() => ensurePathWithin(baseDir, path.join('/', 'home', 'user', 'mcp', 'sub', 'dir'))).toThrow(
        'Path traversal detected'
      )
      expect(() => ensurePathWithin(baseDir, path.join('/', 'home', 'user', 'mcp', 'a', 'b', 'c'))).toThrow(
        'Path traversal detected'
      )
    })

    it('should reject Windows-style path traversal', () => {
      const winBase = 'C:\\Users\\user\\mcp'
      expect(() => ensurePathWithin(winBase, 'C:\\Users\\user\\mcp\\..\\..\\Windows\\System32')).toThrow(
        'Path traversal detected'
      )
    })

    it('should reject null byte attacks', () => {
      const maliciousPath = path.join(baseDir, 'server\x00/../../../etc/passwd')
      expect(() => ensurePathWithin(baseDir, maliciousPath)).toThrow('Path traversal detected')
    })

    it('should handle encoded traversal attempts', () => {
      expect(() => ensurePathWithin(baseDir, path.join('/', 'home', 'user', 'mcp', '..', 'escape'))).toThrow(
        'Path traversal detected'
      )
    })
  })

  describe('edge cases', () => {
    it('should reject base directory itself', () => {
      expect(() => ensurePathWithin(baseDir, baseDir)).toThrow('Path traversal detected')
    })

    // Skip this test on Windows
    const testFn = process.platform === 'win32' ? it.skip : it

    testFn('should handle relative path construction', () => {
      const target = path.join(baseDir, 'server-name')
      expect(ensurePathWithin(baseDir, target)).toBe(path.resolve(target))
    })
  })
})

describe('validateCommand', () => {
  describe('valid commands', () => {
    it('should accept simple command names', () => {
      expect(validateCommand('node')).toBe('node')
      expect(validateCommand('python')).toBe('python')
      expect(validateCommand('npx')).toBe('npx')
      expect(validateCommand('uvx')).toBe('uvx')
    })

    it('should accept absolute paths', () => {
      expect(validateCommand('/usr/bin/node')).toBe('/usr/bin/node')
      expect(validateCommand('/usr/local/bin/python3')).toBe('/usr/local/bin/python3')
      expect(validateCommand('C:\\Program Files\\nodejs\\node.exe')).toBe('C:\\Program Files\\nodejs\\node.exe')
    })

    it('should accept relative paths starting with ./', () => {
      expect(validateCommand('./node_modules/.bin/tsc')).toBe('./node_modules/.bin/tsc')
      expect(validateCommand('.\\scripts\\run.bat')).toBe('.\\scripts\\run.bat')
    })

    it('should trim whitespace', () => {
      expect(validateCommand('  node  ')).toBe('node')
      expect(validateCommand('\tpython\n')).toBe('python')
    })
  })

  describe('path traversal prevention', () => {
    it('should reject commands with path traversal (Unix style)', () => {
      expect(() => validateCommand('../../../bin/sh')).toThrow('path traversal detected')
      expect(() => validateCommand('../../etc/passwd')).toThrow('path traversal detected')
      expect(() => validateCommand('/usr/../../../bin/sh')).toThrow('path traversal detected')
    })

    it('should reject commands with path traversal (Windows style)', () => {
      expect(() => validateCommand('..\\..\\..\\Windows\\System32\\cmd.exe')).toThrow('path traversal detected')
      expect(() => validateCommand('..\\..\\Windows\\System32\\calc.exe')).toThrow('path traversal detected')
      expect(() => validateCommand('C:\\..\\..\\Windows\\System32\\cmd.exe')).toThrow('path traversal detected')
    })

    it('should reject just ".."', () => {
      expect(() => validateCommand('..')).toThrow('path traversal detected')
    })

    it('should reject mixed style path traversal', () => {
      expect(() => validateCommand('../..\\mixed/..\\attack')).toThrow('path traversal detected')
    })
  })

  describe('null byte injection', () => {
    it('should reject commands with null bytes', () => {
      expect(() => validateCommand('node\x00.exe')).toThrow('null byte detected')
      expect(() => validateCommand('python\0')).toThrow('null byte detected')
    })
  })

  describe('edge cases', () => {
    it('should reject empty strings', () => {
      expect(() => validateCommand('')).toThrow('command must be a non-empty string')
      expect(() => validateCommand('   ')).toThrow('command cannot be empty')
    })

    it('should reject non-string input', () => {
      // @ts-expect-error - testing runtime behavior
      expect(() => validateCommand(null)).toThrow('command must be a non-empty string')
      // @ts-expect-error - testing runtime behavior
      expect(() => validateCommand(undefined)).toThrow('command must be a non-empty string')
      // @ts-expect-error - testing runtime behavior
      expect(() => validateCommand(123)).toThrow('command must be a non-empty string')
    })
  })

  describe('real-world attack scenarios', () => {
    it('should prevent Windows system32 command injection', () => {
      expect(() => validateCommand('../../../../Windows/System32/cmd.exe')).toThrow('path traversal detected')
      expect(() => validateCommand('..\\..\\..\\..\\Windows\\System32\\powershell.exe')).toThrow(
        'path traversal detected'
      )
    })

    it('should prevent Unix bin injection', () => {
      expect(() => validateCommand('../../../../bin/bash')).toThrow('path traversal detected')
      expect(() => validateCommand('../../../usr/bin/curl')).toThrow('path traversal detected')
    })
  })
})

describe('validateArgs', () => {
  describe('valid arguments', () => {
    it('should accept normal arguments', () => {
      expect(validateArgs(['--version'])).toEqual(['--version'])
      expect(validateArgs(['-y', '@anthropic/mcp-server'])).toEqual(['-y', '@anthropic/mcp-server'])
      expect(validateArgs(['install', 'package-name'])).toEqual(['install', 'package-name'])
    })

    it('should accept arguments with safe paths', () => {
      expect(validateArgs(['./src/index.ts'])).toEqual(['./src/index.ts'])
      expect(validateArgs(['/absolute/path/file.js'])).toEqual(['/absolute/path/file.js'])
    })

    it('should accept empty array', () => {
      expect(validateArgs([])).toEqual([])
    })
  })

  describe('path traversal prevention', () => {
    it('should reject arguments with path traversal', () => {
      expect(() => validateArgs(['../../../etc/passwd'])).toThrow('path traversal detected')
      expect(() => validateArgs(['--config', '../../secrets.json'])).toThrow('path traversal detected')
      expect(() => validateArgs(['..\\..\\Windows\\System32\\config'])).toThrow('path traversal detected')
    })

    it('should only check path-like arguments', () => {
      // Arguments without path separators should pass even with dots
      expect(validateArgs(['..version'])).toEqual(['..version'])
      expect(validateArgs(['test..name'])).toEqual(['test..name'])
    })
  })

  describe('null byte injection', () => {
    it('should reject arguments with null bytes', () => {
      expect(() => validateArgs(['file\x00.txt'])).toThrow('null byte detected')
      expect(() => validateArgs(['--config', 'path\0name'])).toThrow('null byte detected')
    })
  })

  describe('edge cases', () => {
    it('should reject non-array input', () => {
      // @ts-expect-error - testing runtime behavior
      expect(() => validateArgs('not an array')).toThrow('must be an array')
      // @ts-expect-error - testing runtime behavior
      expect(() => validateArgs(null)).toThrow('must be an array')
    })

    it('should reject non-string elements', () => {
      // @ts-expect-error - testing runtime behavior
      expect(() => validateArgs([123])).toThrow('must be a string')
      // @ts-expect-error - testing runtime behavior
      expect(() => validateArgs(['valid', null])).toThrow('must be a string')
    })
  })
})

describe('buildResolvedEnv', () => {
  const extractDir = path.join('/', 'tmp', 'dxt')

  it('substitutes variables and returns a new object without mutating the input', () => {
    const input = { API_KEY: 'secret', ROOT: '${__dirname}' }
    const result = buildResolvedEnv(input, extractDir)

    expect(result).toEqual({ API_KEY: 'secret', ROOT: extractDir })
    // Input must not be mutated.
    expect(input.ROOT).toBe('${__dirname}')
  })

  it('resolves ${HOME}/${DESKTOP}/${DOCUMENTS}/${DOWNLOADS} via central paths', () => {
    const input = {
      HOME: '${HOME}',
      DESKTOP: '${DESKTOP}',
      DOCUMENTS: '${DOCUMENTS}',
      DOWNLOADS: '${DOWNLOADS}'
    }
    const result = buildResolvedEnv(input, extractDir)

    // The mocked application.getPath returns "/mock/<key>" deterministically.
    expect(result).toEqual({
      HOME: path.resolve('/mock/sys.home'),
      DESKTOP: path.resolve('/mock/sys.desktop'),
      DOCUMENTS: path.resolve('/mock/sys.documents'),
      DOWNLOADS: path.resolve('/mock/sys.downloads')
    })
  })

  it('rejects null bytes in env values', () => {
    expect(() => buildResolvedEnv({ TOKEN: 'abc\0def' }, extractDir)).toThrow('null byte detected')
  })

  it('rejects null bytes in env keys', () => {
    expect(() => buildResolvedEnv({ ['BAD\0KEY']: 'value' }, extractDir)).toThrow('null byte detected')
  })

  it('denylists process-affecting environment variables', () => {
    expect(() => buildResolvedEnv({ NODE_OPTIONS: '--require ./evil.js' }, extractDir)).toThrow('is not allowed')
    expect(() => buildResolvedEnv({ LD_PRELOAD: '/tmp/evil.so' }, extractDir)).toThrow('is not allowed')
    expect(() => buildResolvedEnv({ DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib' }, extractDir)).toThrow('is not allowed')
  })

  it('denylists process-affecting environment variables case-insensitively', () => {
    expect(() => buildResolvedEnv({ node_options: '--require ./evil.js' }, extractDir)).toThrow('is not allowed')
    expect(() => buildResolvedEnv({ ld_preload: '/tmp/evil.so' }, extractDir)).toThrow('is not allowed')
    expect(() => buildResolvedEnv({ dyld_insert_libraries: '/tmp/evil.dylib' }, extractDir)).toThrow('is not allowed')
  })
})

describe('validatePackageUploadPayload', () => {
  it('accepts a matching package extension and returns a buffer', () => {
    const data = new Uint8Array([1, 2, 3])

    const buffer = validatePackageUploadPayload(data, 'server.mcpb', 'mcpb')

    expect(Buffer.isBuffer(buffer)).toBe(true)
    expect([...buffer]).toEqual([1, 2, 3])
  })

  it('rejects path-like file names before temp file creation', () => {
    const data = new Uint8Array([1])

    expect(() => validatePackageUploadPayload(data, '../server.dxt', 'dxt')).toThrow('path separators')
    expect(() => validatePackageUploadPayload(data, 'nested/server.dxt', 'dxt')).toThrow('path separators')
  })

  it('rejects wrong extensions, empty names, and empty payloads', () => {
    expect(() => validatePackageUploadPayload(new Uint8Array([1]), 'server.zip', 'dxt')).toThrow('expected a .dxt')
    expect(() => validatePackageUploadPayload(new Uint8Array([1]), '', 'dxt')).toThrow('cannot be empty')
    expect(() => validatePackageUploadPayload(new Uint8Array(), 'server.dxt', 'dxt')).toThrow('cannot be empty')
  })
})

// BaseService permits one instance per test file, so every describe below shares this one
// and re-points the mocked path roots per test.
const sharedService = new McpPackageService()

describe('McpPackageService package directory replacement', () => {
  it('stages the new package before swapping it into the final directory', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-package-'))
    const finalDir = path.join(root, 'server-demo')
    const sourceDir = path.join(root, 'source')
    const getPath = vi.mocked(application.getPath)
    const defaultGetPath = (key: string, filename?: string): string =>
      filename ? `/mock/${key}/${filename}` : `/mock/${key}`

    getPath.mockImplementation((key: string, filename?: string) => {
      if (key === 'feature.mcp') {
        return filename ? path.join(root, filename) : root
      }
      return defaultGetPath(key, filename)
    })

    fs.mkdirSync(finalDir)
    fs.writeFileSync(path.join(finalDir, 'version.txt'), 'old')
    fs.mkdirSync(sourceDir)
    fs.writeFileSync(path.join(sourceDir, 'version.txt'), 'new')

    try {
      await (sharedService as any).replacePackageDirectory(sourceDir, finalDir, 'server-demo')

      expect(fs.readFileSync(path.join(finalDir, 'version.txt'), 'utf-8')).toBe('new')
      expect(fs.readdirSync(root).filter((entry) => entry.includes('.staged-') || entry.includes('.backup-'))).toEqual(
        []
      )
    } finally {
      getPath.mockImplementation(defaultGetPath)
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('McpPackageService package upload collision guard', () => {
  const MANIFEST = {
    dxt_version: '0.1',
    name: 'demo',
    version: '1.0.0',
    server: { mcp_config: { command: 'node', args: [] } }
  }

  function buildDxt(entries: Record<string, string | Buffer>): Promise<ArrayBuffer> {
    const zip = new JSZip()
    for (const [name, content] of Object.entries(entries)) zip.file(name, content)
    return zip.generateAsync({ type: 'arraybuffer' })
  }

  // BaseService only allows one instance per test file, so reuse the shared service and
  // swap the path roots per test.
  async function withServiceRoot<T>(run: () => Promise<T>): Promise<T> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-upload-'))
    const getPath = vi.mocked(application.getPath)
    const defaultGetPath = (key: string, filename?: string): string =>
      filename ? `/mock/${key}/${filename}` : `/mock/${key}`

    getPath.mockImplementation((key: string, filename?: string) => {
      if (key === 'feature.dxt.uploads.temp') return filename ? path.join(root, filename) : root
      if (key === 'feature.mcp') return filename ? path.join(root, filename) : root
      return defaultGetPath(key, filename)
    })

    try {
      return await run()
    } finally {
      getPath.mockImplementation(defaultGetPath)
      fs.rmSync(root, { recursive: true, force: true })
    }
  }

  it.each([
    ['entry names differing only in case', ['manifest.json', 'Scripts/setup.sh', 'scripts/setup.sh']],
    ['names differing only in Unicode composition', ['manifest.json', 'caf\u00e9/x.js', 'cafe\u0301/x.js']]
  ])('rejects a DXT whose %s, before extracting anything', async (_case, names) => {
    const entries: Record<string, string> = {}
    for (const name of names) {
      entries[name] = name === 'manifest.json' ? JSON.stringify(MANIFEST) : `// ${name}`
    }

    const result = await withServiceRoot(async () => sharedService.uploadDxt(await buildDxt(entries), 'demo.dxt'))

    expect(result.success).toBe(false)
    expect(result.error).toMatch(/collide once case and Unicode are normalized/)
  })

  it('installs a DXT with same-named files in different directories', async () => {
    const result = await withServiceRoot(async () =>
      sharedService.uploadDxt(
        await buildDxt({
          'manifest.json': JSON.stringify(MANIFEST),
          'README.md': '# root',
          'docs/readme.md': '# docs'
        }),
        'demo.dxt'
      )
    )

    expect(result.error).toBeUndefined()
    expect(result.success).toBe(true)
  })

  it('returns platform-resolved launch config alongside upload metadata', async () => {
    const manifestWithOverride = {
      ...MANIFEST,
      server: {
        mcp_config: {
          command: 'node',
          args: ['${__dirname}/scripts/base.js'],
          env: { BASE: '1', SHARED: 'base' },
          platform_overrides: {
            [process.platform]: {
              command: 'bun',
              args: ['${__dirname}/scripts/platform.js'],
              env: { SHARED: 'platform', EXTRA: '2' }
            }
          }
        }
      }
    }

    const result = await withServiceRoot(async () =>
      sharedService.uploadDxt(
        await buildDxt({
          'manifest.json': JSON.stringify(manifestWithOverride),
          'scripts/base.js': '// base entry',
          'scripts/platform.js': '// platform entry'
        }),
        'demo.dxt'
      )
    )

    expect(result.error).toBeUndefined()
    expect(result.success).toBe(true)
    expect(result.data?.resolvedConfig).toMatchObject({
      command: 'bun',
      args: [`${result.data!.extractDir}/scripts/platform.js`],
      env: { BASE: '1', SHARED: 'platform', EXTRA: '2' }
    })
  })

  it('drops removed platform-only env variables after replacing a same-name package', async () => {
    const firstManifest = {
      ...MANIFEST,
      server: {
        mcp_config: {
          command: 'node',
          args: ['${__dirname}/scripts/base.js'],
          env: { BASE: '1' },
          platform_overrides: {
            [process.platform]: {
              env: { OBSOLETE_PLATFORM_VAR: 'old' }
            }
          }
        }
      }
    }
    const replacementManifest = {
      ...MANIFEST,
      server: {
        mcp_config: {
          command: 'node',
          args: ['${__dirname}/scripts/base.js'],
          env: { BASE: '2' }
        }
      }
    }

    await withServiceRoot(async () => {
      const first = await sharedService.uploadDxt(
        await buildDxt({
          'manifest.json': JSON.stringify(firstManifest),
          'scripts/base.js': '// v1'
        }),
        'demo.dxt'
      )
      expect(first.success).toBe(true)
      expect(first.data?.resolvedConfig?.env).toEqual({ BASE: '1', OBSOLETE_PLATFORM_VAR: 'old' })

      const replaced = await sharedService.uploadDxt(
        await buildDxt({
          'manifest.json': JSON.stringify(replacementManifest),
          'scripts/base.js': '// v2'
        }),
        'demo.dxt'
      )
      expect(replaced.success).toBe(true)
      const resolvedAfterReplacement = sharedService.getResolvedMcpConfig(first.data!.extractDir)
      expect(resolvedAfterReplacement?.env).toEqual({ BASE: '2' })
      expect(resolvedAfterReplacement?.env).not.toHaveProperty('OBSOLETE_PLATFORM_VAR')
    })
  })
})
