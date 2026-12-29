import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { BaseService } from '@main/core/lifecycle'
import { regionService } from '@main/services/RegionService'

import { serializeError } from '../../../utils/serializeError'
import { claudeCodeBinaryManifest } from '../binaryManifest'
import {
  ClaudeCodeBinaryService,
  ClaudeCodeRuntimeUnavailableError,
  claudeBinaryTarget,
  isInsideAppAsar
} from '../ClaudeCodeBinaryService'
import {
  createClaudeCodeProcessDiagnostics,
  createClaudeCodeProcessExitError,
  recordClaudeCodeSpawnError
} from '../processExitDiagnostics'

vi.mock('../binaryManifest', () => ({ claudeCodeBinaryManifest: { version: '1.2.3', packages: {} } }))
vi.mock('@main/services/RegionService', () => ({ regionService: { isInChina: vi.fn() } }))

let root: string
let service: ClaudeCodeBinaryService

beforeEach(async () => {
  BaseService.resetInstances()
  claudeCodeBinaryManifest.packages = {}
  root = await mkdtemp(path.join(os.tmpdir(), 'claude-missing-'))
  vi.mocked(application.getPath).mockReturnValue(root)
  vi.mocked(regionService.isInChina).mockResolvedValue(false)
  service = new ClaudeCodeBinaryService()
})

afterEach(async () => {
  await service._doStop()
  await rm(root, { recursive: true, force: true })
})

/** Writes an otherwise-valid installed runtime under `base`, so archive/unpacked assertions exercise the archive guard rather than the missing-file branch. */
async function writeValidInstall(base: string): Promise<string> {
  const target = claudeBinaryTarget(
    process.platform,
    process.arch,
    process.platform === 'linux'
      ? (process.report.getReport() as { header: { glibcVersionRuntime?: string } }).header.glibcVersionRuntime
      : undefined
  )
  const integrity = 'sha512-valid-install'
  claudeCodeBinaryManifest.packages = { [target]: { name: 'claude-code', integrity } }
  const installDir = path.join(base, claudeCodeBinaryManifest.version, target)
  const executable = path.join(installDir, process.platform === 'win32' ? 'claude.exe' : 'claude')
  const content = 'fake-claude-binary'
  await mkdir(installDir, { recursive: true })
  await writeFile(executable, content)
  if (process.platform !== 'win32') await chmod(executable, 0o755)
  await writeFile(
    path.join(installDir, 'installed.json'),
    JSON.stringify({ integrity, size: Buffer.byteLength(content) })
  )
  return executable
}

describe('Claude Code missing-runtime fail-fast (#21898)', () => {
  it('refuses to start the SDK with a typed actionable error that names no filesystem path to the renderer', () => {
    let thrown: unknown
    try {
      service.requireExecutable()
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(ClaudeCodeRuntimeUnavailableError)
    const typed = thrown as ClaudeCodeRuntimeUnavailableError
    expect(typed.name).toBe('ClaudeCodeRuntimeUnavailableError')
    expect(typed.i18nKey).toBe('claude_code_runtime_missing')
    expect(typed.detailI18nKey).toBe('claude_code_runtime_missing_detail')
    expect(typed.executable).toContain('1.2.3')
    expect(typed.executable).not.toContain('app.asar')

    const serialized = serializeError(typed)
    expect(serialized.i18nKey).toBe('claude_code_runtime_missing')
    expect(serialized.detailI18nKey).toBe('claude_code_runtime_missing_detail')
    expect(JSON.stringify(serialized)).not.toContain(typed.executable)
  })

  it('resolves the runtime under userData, never inside the application image', () => {
    const executable = service.getExecutablePath()
    expect(executable).toContain('1.2.3')
    expect(executable).not.toContain('app.asar')
    expect(executable).not.toContain('app.asar.unpacked')
  })

  it('rejects an otherwise-valid app.asar-resolved executable instead of handing it to the SDK', async () => {
    const base = path.join(root, 'app.asar', 'data')
    const executable = await writeValidInstall(base)
    vi.mocked(application.getPath).mockReturnValue(base)
    BaseService.resetInstances()
    const stale = new ClaudeCodeBinaryService()
    // The fixture is a valid installation, so only the archive guard can reject it:
    // removing the guard would return `executable` instead of throwing.
    expect(stale.getInstalledExecutable()).toBe(executable)
    expect(() => stale.requireExecutable()).toThrowError(ClaudeCodeRuntimeUnavailableError)
    BaseService.resetInstances()
  })

  it('launches an otherwise-valid runtime under a relocated app.asar.unpacked profile', async () => {
    // `app.asar.unpacked` is a real directory (often a user-chosen profile name
    // outside the application trees), not the archive itself.
    const base = path.join(root, 'app.asar.unpacked', 'CherryData')
    const executable = await writeValidInstall(base)
    vi.mocked(application.getPath).mockReturnValue(base)
    BaseService.resetInstances()
    const relocated = new ClaudeCodeBinaryService()
    expect(relocated.requireExecutable()).toBe(executable)
    BaseService.resetInstances()
  })

  it('matches only real app.asar path segments, not sibling directories', () => {
    expect(isInsideAppAsar(path.join('C:', 'data', 'app.asar', 'file'))).toBe(true)
    expect(isInsideAppAsar(path.join('C:', 'data', 'app.asar.unpacked', 'file'))).toBe(false)
    expect(isInsideAppAsar(path.join('C:', 'data', 'app.asar-backups', 'claude'))).toBe(false)
    expect(isInsideAppAsar(path.join('C:', 'data', 'my-app.asar-files', 'claude'))).toBe(false)
  })

  it('treats backslashes as filename characters on POSIX, not separators', () => {
    // A relocated profile directory named `profiles\app.asar\work` is a single valid
    // path component on macOS/Linux — only Windows treats `\` as a separator.
    expect(isInsideAppAsar('profiles\\app.asar\\work', 'darwin')).toBe(false)
    expect(isInsideAppAsar('profiles\\app.asar\\work', 'linux')).toBe(false)
    expect(isInsideAppAsar('profiles\\app.asar\\work', 'win32')).toBe(true)
    expect(isInsideAppAsar('/data/app.asar/file', 'darwin')).toBe(true)
    expect(isInsideAppAsar('C:\\data\\app.asar\\file', 'win32')).toBe(true)
  })

  it('maps an unsupported platform to dedicated recovery copy', () => {
    claudeCodeBinaryManifest.packages = {}
    const status = service.ensure()
    expect(status).toMatchObject({ phase: 'error', error: 'unsupported' })
    try {
      service.requireExecutable()
      expect.unreachable()
    } catch (error) {
      const typed = error as ClaudeCodeRuntimeUnavailableError
      expect(typed.i18nKey).toBe('claude_code_runtime_unsupported')
      expect(typed.detailI18nKey).toBe('claude_code_runtime_unsupported_detail')
    }
  })
})

describe('Claude Code spawn-failure diagnostics (#21898)', () => {
  it('records the resolved executable and errno while keeping them out of the renderer payload', () => {
    const diagnostics = createClaudeCodeProcessDiagnostics('spawn-ref')
    diagnostics.executable = '/safe/toolchain/claude'
    const spawnError = Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })
    recordClaudeCodeSpawnError(diagnostics, spawnError)

    expect(diagnostics.spawnFailed).toBe(true)
    expect(diagnostics.spawnErrorCode).toBe('ENOENT')
    expect(diagnostics.terminalReason).toContain('/safe/toolchain/claude')
    expect(diagnostics.terminalReason).toContain('ENOENT')

    const serialized = serializeError(createClaudeCodeProcessExitError(new Error('boom'), diagnostics))
    expect(serialized).toMatchObject({
      name: 'ClaudeCodeProcessExitError',
      message: 'Claude Code process failed to start',
      i18nKey: 'claude_code_spawn_failed',
      detailI18nKey: 'claude_code_spawn_failed_detail',
      diagnosticReference: 'spawn-ref'
    })
    expect(serialized.claudeCodeExitCategory).toBeDefined()
    expect(JSON.stringify(serialized)).not.toContain('/safe/toolchain/claude')
  })

  it('does not mark ordinary exits as spawn failures', () => {
    const diagnostics = createClaudeCodeProcessDiagnostics('exit-ref')
    diagnostics.exitCode = 1
    const serialized = serializeError(createClaudeCodeProcessExitError(new Error('boom'), diagnostics))
    expect(serialized).not.toHaveProperty('i18nKey')
  })
})
