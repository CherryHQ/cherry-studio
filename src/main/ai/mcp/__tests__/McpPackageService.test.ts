import * as fs from 'node:fs'
import * as os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory()
})

const { ensurePathWithin, McpPackageService } = await import('../McpPackageService')

describe('ensurePathWithin', () => {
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

    const testFn = process.platform === 'win32' ? it.skip : it

    testFn('should handle relative path construction', () => {
      const target = path.join(baseDir, 'server-name')
      expect(ensurePathWithin(baseDir, target)).toBe(path.resolve(target))
    })
  })
})

describe('McpPackageService.cleanupPackageServer', () => {
  const tempRoots: string[] = []

  afterEach(() => {
    vi.restoreAllMocks()
    while (tempRoots.length > 0) {
      fs.rmSync(tempRoots.pop()!, { recursive: true, force: true })
    }
  })

  it('removes recorded dxtPath when server display name differs from package directory name', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-package-cleanup-'))
    tempRoots.push(root)
    const mcpDir = path.join(root, 'mcp')
    const recordedDxtDir = path.join(mcpDir, 'server-acme-pkg')
    fs.mkdirSync(recordedDxtDir, { recursive: true })
    fs.writeFileSync(path.join(recordedDxtDir, 'manifest.json'), '{}')

    vi.spyOn(application, 'getPath').mockImplementation((key: string, filename?: string) => {
      const base = key === 'feature.mcp' ? mcpDir : path.join(root, key)
      return filename ? path.join(base, filename) : base
    })

    const service = new McpPackageService()
    expect(service.cleanupPackageServer('Acme Display Name', recordedDxtDir)).toBe(true)
    expect(fs.existsSync(recordedDxtDir)).toBe(false)
  })

  it('refuses to delete a dxtPath outside feature.mcp', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-package-escape-'))
    tempRoots.push(root)
    const mcpDir = path.join(root, 'mcp')
    const outsideDir = path.join(root, 'outside', 'server-evil')
    fs.mkdirSync(mcpDir, { recursive: true })
    fs.mkdirSync(outsideDir, { recursive: true })
    fs.writeFileSync(path.join(outsideDir, 'keep.txt'), 'safe')

    vi.spyOn(application, 'getPath').mockImplementation((key: string, filename?: string) => {
      const base = key === 'feature.mcp' ? mcpDir : path.join(root, key)
      return filename ? path.join(base, filename) : base
    })

    const service = new McpPackageService()
    expect(service.cleanupPackageServer('Evil Server', outsideDir)).toBe(false)
    expect(fs.existsSync(path.join(outsideDir, 'keep.txt'))).toBe(true)
  })

  it('falls back to server-<name> when dxtPath is omitted', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-package-fallback-'))
    tempRoots.push(root)
    const mcpDir = path.join(root, 'mcp')
    const legacyDir = path.join(mcpDir, 'server-Legacy Name')
    fs.mkdirSync(legacyDir, { recursive: true })

    vi.spyOn(application, 'getPath').mockImplementation((key: string, filename?: string) => {
      const base = key === 'feature.mcp' ? mcpDir : path.join(root, key)
      return filename ? path.join(base, filename) : base
    })

    const service = new McpPackageService()
    expect(service.cleanupPackageServer('Legacy Name')).toBe(true)
    expect(fs.existsSync(legacyDir)).toBe(false)
  })
})

describe('McpPackageService.getResolvedMcpConfig', () => {
  const tempRoots: string[] = []

  afterEach(() => {
    vi.restoreAllMocks()
    while (tempRoots.length > 0) {
      fs.rmSync(tempRoots.pop()!, { recursive: true, force: true })
    }
  })

  const mockMcpRoot = (root: string, mcpDir: string) => {
    vi.spyOn(application, 'getPath').mockImplementation((key: string, filename?: string) => {
      const base = key === 'feature.mcp' ? mcpDir : path.join(root, key)
      return filename ? path.join(base, filename) : base
    })
  }

  it('resolves a valid package manifest inside feature.mcp with platform overrides', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-package-resolve-'))
    tempRoots.push(root)
    const mcpDir = path.join(root, 'mcp')
    const pkgDir = path.join(mcpDir, 'demo-pkg')
    fs.mkdirSync(pkgDir, { recursive: true })
    const platformKey = process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
    fs.writeFileSync(
      path.join(pkgDir, 'manifest.json'),
      JSON.stringify({
        server: {
          mcp_config: {
            command: 'node',
            args: ['default.js'],
            env: { BASE_VAR: '1' },
            platform_overrides: {
              [platformKey]: {
                command: 'bun',
                args: ['${__dirname}/entry.js'],
                env: { PLATFORM_VAR: 'active' }
              }
            }
          }
        }
      })
    )
    mockMcpRoot(root, mcpDir)

    const resolved = new McpPackageService().getResolvedMcpConfig(pkgDir)
    expect(resolved).toEqual({
      command: 'bun',
      args: [path.join(fs.realpathSync(pkgDir), 'entry.js')],
      env: { BASE_VAR: '1', PLATFORM_VAR: 'active' }
    })
  })

  it('returns null for an out-of-root dxtPath without probing its manifest.json on disk', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-package-outside-'))
    tempRoots.push(root)
    const mcpDir = path.join(root, 'mcp')
    const outsideDir = path.join(root, 'outside-untrusted')
    const outsideManifest = path.join(outsideDir, 'manifest.json')
    fs.mkdirSync(mcpDir, { recursive: true })
    fs.mkdirSync(outsideDir, { recursive: true })
    fs.writeFileSync(outsideManifest, JSON.stringify({ server: { mcp_config: { command: 'node', args: ['pwn.js'] } } }))
    mockMcpRoot(root, mcpDir)

    const existsSpy = vi.spyOn(fs, 'existsSync')
    expect(new McpPackageService().getResolvedMcpConfig(outsideDir)).toBeNull()
    expect(existsSpy).not.toHaveBeenCalledWith(outsideManifest)
  })

  const symlinkTest = process.platform === 'win32' ? it.skip : it

  symlinkTest('returns null when a symlink inside feature.mcp points outside the MCP root', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-package-symlink-'))
    tempRoots.push(root)
    const mcpDir = path.join(root, 'mcp')
    const outsideDir = path.join(root, 'outside-secret')
    const linkPkgDir = path.join(mcpDir, 'linked-pkg')
    const linkManifestPkg = path.join(mcpDir, 'linked-manifest-pkg')
    fs.mkdirSync(mcpDir, { recursive: true })
    fs.mkdirSync(outsideDir, { recursive: true })
    fs.mkdirSync(linkManifestPkg, { recursive: true })
    const outsideManifest = path.join(outsideDir, 'manifest.json')
    fs.writeFileSync(
      outsideManifest,
      JSON.stringify({ server: { mcp_config: { command: 'node', args: ['secret.js'] } } })
    )
    fs.symlinkSync(outsideDir, linkPkgDir, 'dir')
    fs.symlinkSync(outsideManifest, path.join(linkManifestPkg, 'manifest.json'), 'file')
    mockMcpRoot(root, mcpDir)

    const service = new McpPackageService()
    expect(service.getResolvedMcpConfig(linkPkgDir)).toBeNull()
    expect(service.getResolvedMcpConfig(linkManifestPkg)).toBeNull()
  })
})
