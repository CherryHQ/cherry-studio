import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { MockApplicationUtils } from '@test-mocks/main/application'
import { net } from 'electron'
import { create } from 'tar'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { BaseService } from '@main/core/lifecycle'
import { regionService } from '@main/services/RegionService'
import { type AgentSessionEntity, AgentSessionEntitySchema } from '@shared/data/api/schemas/agentSessions'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'

import { claudeCodeBinaryManifest } from '../binaryManifest'
import { ClaudeCodeBinaryService } from '../ClaudeCodeBinaryService'
import { ClaudeCodeRuntimeDriver } from '../ClaudeCodeRuntimeDriver'
import { AgentSessionWorkspaceError } from '../settingsBuilder'

vi.mock('../binaryManifest', () => ({ claudeCodeBinaryManifest: { version: '1.2.3', packages: {} } }))
vi.mock('@main/services/RegionService', () => ({ regionService: { isInChina: vi.fn() } }))

let root: string
let workspaceDir: string
let archive: Buffer
let binaryService: ClaudeCodeBinaryService
let driver: ClaudeCodeRuntimeDriver
const filename = process.platform === 'win32' ? 'claude.exe' : 'claude'

function createSession(workspacePath: string): AgentSessionEntity {
  return AgentSessionEntitySchema.parse({
    id: 'session-1',
    agentId: 'agent-1',
    name: 'Claude Session',
    isNameManuallyEdited: false,
    workspaceId: 'workspace-1',
    workspace: {
      id: 'workspace-1',
      name: 'Workspace',
      path: workspacePath,
      type: AGENT_WORKSPACE_TYPE.USER,
      orderKey: 'a0',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    },
    orderKey: 'a0',
    lastActivityAt: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  })
}

beforeEach(async () => {
  BaseService.resetInstances()
  MockApplicationUtils.resetServices()
  root = await mkdtemp(path.join(os.tmpdir(), 'claude-driver-validate-'))
  workspaceDir = path.join(root, 'workspace')
  await mkdir(workspaceDir, { recursive: true })
  await mkdir(path.join(root, 'fixture/package'), { recursive: true })
  await writeFile(path.join(root, 'fixture/package', filename), 'native-cli-fixture')
  await create({ gzip: true, file: path.join(root, 'fixture.tgz'), cwd: path.join(root, 'fixture') }, ['package'])
  archive = await readFile(path.join(root, 'fixture.tgz'))
  for (const target of [
    'darwin-arm64',
    'darwin-x64',
    'linux-arm64',
    'linux-arm64-musl',
    'linux-x64',
    'linux-x64-musl',
    'win32-arm64',
    'win32-x64'
  ]) {
    claudeCodeBinaryManifest.packages[target] = {
      name: `@anthropic-ai/claude-agent-sdk-${target}`,
      integrity: `sha512-${createHash('sha512').update(archive).digest('base64')}`
    }
  }
  claudeCodeBinaryManifest.version = '1.2.3'
  vi.mocked(application.getPath).mockReturnValue(path.join(root, 'binary'))
  vi.mocked(regionService.isInChina).mockResolvedValue(false)
  vi.mocked(net.fetch)
    .mockReset()
    .mockImplementation(
      async () => new Response(new Uint8Array(archive), { headers: { 'content-length': String(archive.length) } })
    )
  binaryService = new ClaudeCodeBinaryService()
  MockApplicationUtils.setService('ClaudeCodeBinaryService', binaryService)
  driver = new ClaudeCodeRuntimeDriver()
})

afterEach(async () => {
  await binaryService._doStop()
  MockApplicationUtils.resetServices()
  await rm(root, { recursive: true, force: true })
})

describe('ClaudeCodeRuntimeDriver.validateSession', () => {
  it('does not retry a cached runtime error when called with default options', async () => {
    const session = createSession(workspaceDir)
    vi.mocked(net.fetch).mockRejectedValue(new Error('offline'))
    await expect(driver.validateSession(session)).rejects.toThrow()
    expect(binaryService.getStatus()).toMatchObject({ phase: 'error', error: 'network' })
    const fetchCallsBefore = vi.mocked(net.fetch).mock.calls.length

    await expect(driver.validateSession(session)).rejects.toThrow()
    expect(vi.mocked(net.fetch).mock.calls).toHaveLength(fetchCallsBefore)
    expect(binaryService.getStatus()).toMatchObject({ phase: 'error', error: 'network' })
  })

  it('retries a cached runtime error when retryRuntime is true and proceeds to workspace validation', async () => {
    const session = createSession(workspaceDir)
    vi.mocked(net.fetch).mockRejectedValue(new Error('offline'))
    await expect(driver.validateSession(session)).rejects.toThrow()
    expect(binaryService.getStatus()).toMatchObject({ phase: 'error', error: 'network' })

    vi.mocked(net.fetch).mockImplementation(async () => new Response(new Uint8Array(archive)))
    await expect(driver.validateSession(session, { retryRuntime: true })).resolves.toBeUndefined()
    expect(binaryService.getStatus().phase).toBe('ready')
    expect(binaryService.getInstalledExecutable()).toBeDefined()

    const fetchCallsAfterReady = vi.mocked(net.fetch).mock.calls.length
    const missingWorkspaceSession = createSession(path.join(root, 'missing-workspace'))
    await expect(driver.validateSession(missingWorkspaceSession, { retryRuntime: true })).rejects.toBeInstanceOf(
      AgentSessionWorkspaceError
    )
    expect(vi.mocked(net.fetch).mock.calls).toHaveLength(fetchCallsAfterReady)
  })

  it('rejects without publishing an executable when retryRuntime fails again', async () => {
    const session = createSession(workspaceDir)
    vi.mocked(net.fetch).mockRejectedValue(new Error('offline'))
    await expect(driver.validateSession(session)).rejects.toThrow()
    expect(binaryService.getStatus()).toMatchObject({ phase: 'error', error: 'network' })

    vi.mocked(net.fetch).mockImplementation(async () => new Response('corrupt'))
    await expect(driver.validateSession(session, { retryRuntime: true })).rejects.toThrow()
    expect(binaryService.getStatus()).toMatchObject({ phase: 'error', error: 'integrity' })
    expect(binaryService.getInstalledExecutable()).toBeUndefined()
  })
})
