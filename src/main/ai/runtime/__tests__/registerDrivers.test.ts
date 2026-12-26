import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { AGENT_RUNTIME_CAPABILITIES } from '@shared/ai/agentRuntimeCapabilities'
import type { AgentType } from '@shared/data/types/agent'

import * as claudeCode from '../claudeCode'
import { AgentSessionForkError, type RuntimeForkInput, type RuntimeForkResult } from '../fork'
import { registerRuntimeDrivers } from '../registerDrivers'
import { runtimeDriverRegistry } from '../registry'

describe('registerRuntimeDrivers', () => {
  afterEach(() => {
    MockApplicationUtils.resetServices()
    runtimeDriverRegistry.clearForTest()
    vi.restoreAllMocks()
  })

  it('routes cleanup through the registered Claude driver without starting the SDK', async () => {
    const retryWorkspaceCleanup = vi.fn(async (id: string) => id === 'warm')
    MockApplicationUtils.setService('ClaudeCodeWarmQueryManager', { retryWorkspaceCleanup })
    const load = vi.spyOn(claudeCode, 'createClaudeCodeRuntimeDriver')
    registerRuntimeDrivers()
    const driver = runtimeDriverRegistry.getAgentSessionDriver('claude-code')!
    expect(await driver.retryWorkspaceCleanup?.('other')).toBe(false)
    retryWorkspaceCleanup.mockRejectedValueOnce(new Error('still closing'))
    await expect(driver.retryWorkspaceCleanup!('warm')).rejects.toThrow('still closing')
    expect(await driver.retryWorkspaceCleanup!('warm')).toBe(true)
    expect(load).not.toHaveBeenCalled()
  })

  it('forwards native forks through the registered lazy Claude driver without opening a connection', async () => {
    const result: RuntimeForkResult = { resumeToken: 'child-native', checkpoints: [], publish: [] }
    const implementation = {
      type: 'claude-code',
      validateSession: vi.fn(),
      connect: vi.fn(),
      fork: vi.fn().mockResolvedValue(result)
    }
    const load = vi.spyOn(claudeCode, 'createClaudeCodeRuntimeDriver').mockResolvedValue(implementation)
    registerRuntimeDrivers()
    expect(load).not.toHaveBeenCalled()
    const driver = runtimeDriverRegistry.getAgentSessionDriver('claude-code')!
    const checkpoint = {
      runtime: 'claude-code' as const,
      runtimeSessionId: 'source-native',
      messageUuid: '3804e4f9-80b1-4c2b-bd94-83e97d6c4269',
      configDir: '/config'
    }
    const input: RuntimeForkInput = {
      sourceSessionId: 'source',
      targetSessionId: 'child',
      targetCwd: '/child',
      artifactDirectory: '/owned',
      checkpoint,
      checkpoints: [checkpoint],
      signal: new AbortController().signal
    }
    expect(driver.fork).toBeTypeOf('function')
    await expect(driver.fork!(input)).resolves.toEqual(result)
    expect(implementation.fork).toHaveBeenCalledWith(input)
    expect(implementation.connect).not.toHaveBeenCalled()
    await expect(driver.fork!(input)).resolves.toEqual(result)
    expect(load).toHaveBeenCalledTimes(1)
    implementation.fork.mockRejectedValueOnce(new AgentSessionForkError('history_corrupt'))
    await expect(driver.fork!(input)).rejects.toMatchObject({ reason: 'history_corrupt' })
    const controller = new AbortController()
    controller.abort(new Error('cancelled'))
    await expect(driver.fork!({ ...input, signal: controller.signal })).rejects.toThrow('cancelled')
    expect(implementation.fork).toHaveBeenCalledTimes(3)
  })

  it('registers the durable Pi probe without the retired driver', () => {
    registerRuntimeDrivers()
    expect(runtimeDriverRegistry.getAgentSessionDriver('pi-durable')?.probeFork).toBeTypeOf('function')
    expect(runtimeDriverRegistry.getAgentSessionDriver('pi')).toBeUndefined()
  })

  it('probes real Claude history through the registered driver', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'registry-probe-'))
    try {
      const project = path.join(directory, 'projects', 'project')
      await mkdir(project, { recursive: true })
      const session = randomUUID(),
        present = randomUUID(),
        absent = randomUUID()
      await writeFile(
        path.join(project, `${session}.jsonl`),
        JSON.stringify({ uuid: present, type: 'assistant' }) + '\n'
      )
      registerRuntimeDrivers()
      const driver = runtimeDriverRegistry.getAgentSessionDriver('claude-code')!
      const candidate = (id: string) => ({
        messageId: id,
        checkpoint: {
          runtime: 'claude-code' as const,
          runtimeSessionId: session,
          messageUuid: id,
          configDir: directory
        },
        checkpoints: [],
        cwd: directory
      })
      const results = await driver.probeFork!([candidate(present), candidate(absent)])
      expect(results.get(present)).toEqual({ enabled: true })
      expect(results.get(absent)).toEqual({ enabled: false, reason: 'history_missing' })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  // Guards the descriptor↔registry pairing: a merge that drops a driver
  // registration (as happened to pi in the barrel refactor) fails here
  // instead of at session-open time.
  it('registers an agent-session driver for every AgentType in AGENT_RUNTIME_CAPABILITIES', () => {
    registerRuntimeDrivers()
    const types = Object.keys(AGENT_RUNTIME_CAPABILITIES) as AgentType[]
    for (const type of types) {
      expect(runtimeDriverRegistry.getAgentSessionDriver(type), `missing driver for agent type "${type}"`).toBeDefined()
    }
  })
})
