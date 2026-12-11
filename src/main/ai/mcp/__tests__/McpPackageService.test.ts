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
