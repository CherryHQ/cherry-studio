import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { application } from '@application'
import { defineServerPlugin } from '@cherrystudio/plugin-sdk/server'
import {
  type AgentTurnAfterInput,
  agentTurnAfterHook,
  type AgentTurnBeforeInput,
  agentTurnBeforeHook
} from '@cherrystudio/plugin-sdk/server/agent'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { localLaunch } from '@main/ai/runtime/__tests__/fixtures/localLaunch'
import { LocalConnection } from '@main/ai/runtime/LocalConnection'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import type { AgentRuntimeUserInput } from '@main/ai/runtime/types'
import type { StartRuntimeTurnInput } from '@main/ai/streamManager/AiStreamManager'
import { pipeMessageStream } from '@main/ai/streamManager/pipeMessageStream'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { PluginRegistryService } from '@main/services/plugins/PluginRegistryService'

import { AgentSessionRuntimeService } from '../AgentSessionRuntimeService'

const dbh = setupTestDatabase()

describe('AgentSessionRuntimeService plugin turn hooks', () => {
  beforeEach(() => {
    BaseService.resetInstances()
    runtimeDriverRegistry.clearForTest()
  })

  it('keeps beginTurn synchronous, awaits before-hook prior to connection.send, and fires before/after for normal and queued turns without leaking prompt text', async () => {
    dbh.db
      .insert(agentTable)
      .values({ id: 'agent', type: 'local', name: 'Local', instructions: '', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'workspace', name: 'Workspace', path: '/test/repo', type: 'user', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: 'root', agentId: 'agent', workspaceId: 'workspace', name: 'Root', orderKey: 'a0' })
      .run()

    const user1 = messages.saveMessage({
      sessionId: 'root',
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Secret user prompt 1' }] } }
    })
    const reply1 = messages.saveMessage({
      sessionId: 'root',
      message: { role: 'assistant', status: 'pending', data: { parts: [] } }
    })
    const user2 = messages.saveMessage({
      sessionId: 'root',
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Secret user prompt 2' }] } }
    })

    const timeline: string[] = []
    const beforeInputs: AgentTurnBeforeInput[] = []
    const afterInputs: AgentTurnAfterInput[] = []
    const beforeGates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    const sendGates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    let beforeIndex = 0
    let sendIndex = 0

    const registry = new PluginRegistryService()
    await registry.registerPlugin(
      defineServerPlugin({
        id: 'fixture.turn-order',
        setup: (ctx) => {
          ctx.hooks.tap(agentTurnBeforeHook, async (input) => {
            const idx = beforeIndex++
            beforeInputs.push(input)
            timeline.push(`before-start:${input.assistantMessageId}`)
            await beforeGates[idx]?.promise
            timeline.push(`before-end:${input.assistantMessageId}`)
          })
          ctx.hooks.tap(agentTurnAfterHook, async (input) => {
            afterInputs.push(input)
            timeline.push(`after:${input.assistantMessageId}:${input.status}`)
          })
        }
      })
    )

    const container = application.getContainer()
    vi.spyOn(application, 'getExisting').mockImplementation((name) =>
      name === 'PluginRegistryService' ? registry : container.getInstance(name)
    )

    const service = new AgentSessionRuntimeService()
    const queuedStreams: Promise<unknown>[] = []
    const mockStreamManager = {
      startRuntimeTurn: vi.fn((opts: StartRuntimeTurnInput) => {
        const { runtime } = opts.request
        if (runtime?.kind !== 'agent-session' || !opts.abortController || !opts.request.messageId)
          throw new Error('Expected an Agent turn')
        const source = service.openTurnStream({
          sessionId: runtime.sessionId,
          turnId: runtime.turnId,
          signal: opts.abortController.signal
        })
        const reading = pipeMessageStream(
          source,
          opts.abortController.signal,
          { id: opts.request.messageId, role: 'assistant' },
          () => {},
          () => {},
          () => {}
        ).then(() => {
          service.markTurnTerminal(runtime.sessionId, 'success', runtime.turnId)
        })
        queuedStreams.push(reading)
      })
    }
    vi.spyOn(application, 'get').mockImplementation(((name: string) =>
      name === 'AiStreamManager' ? mockStreamManager : container.get(name)) as typeof application.get)

    class TestConnection extends LocalConnection {
      async send(input: AgentRuntimeUserInput) {
        const idx = sendIndex++
        timeline.push(`send:${input.message.id}`)
        this.begin(input.message.id)
        this.content(`reply-${idx + 1}`)
        await sendGates[idx]?.promise
        this.endContent()
        this.finish()
      }
      protected async stop() {}
    }

    const runtime = agentProviderService.createRuntimeTx(dbh.db, {
      name: 'Codex',
      settings: { enabled: true, presetId: 'codex' }
    })
    const config = agentProviderService.setAgentBindingTx(dbh.db, 'agent', { runtimeId: runtime.id, enabled: true })
    const launch = localLaunch(config, config.providerId)
    runtimeDriverRegistry.register({
      type: 'local',
      getExecutionId: () => 'runtime:agent',
      validateSession: () => {},
      connect: async () => new TestConnection('root', 'agent', launch.config, launch.target)
    })

    onTestFinished(async () => {
      beforeGates.forEach((g) => g.resolve())
      sendGates.forEach((g) => g.resolve())
      await service.closeSession('root')
      runtimeDriverRegistry.clearForTest()
      MockApplicationUtils.resetServices()
      vi.restoreAllMocks()
    })

    // 1. beginTurn remains synchronous and returns a runtime handle immediately.
    const handle = service.beginTurn({
      sessionId: 'root',
      topicId: 'agent-session:root',
      agentId: 'agent',
      agentType: 'local',
      modelId: 'runtime:agent',
      assistantMessageId: reply1.id,
      userMessage: user1
    })
    expect(handle).toMatchObject({ turnId: expect.any(String), abortController: expect.any(AbortController) })

    const source1 = service.openTurnStream({
      sessionId: 'root',
      turnId: handle.turnId,
      signal: handle.abortController.signal
    })
    const reading1 = pipeMessageStream(
      source1,
      handle.abortController.signal,
      { id: reply1.id, role: 'assistant' },
      () => {},
      () => {},
      () => {}
    )

    // Before-hook starts and blocks connection.send until baseline capture completes.
    await expect.poll(() => timeline).toEqual([`before-start:${reply1.id}`])
    expect(timeline.some((entry) => entry.startsWith('send:'))).toBe(false)

    beforeGates[0].resolve()
    await expect.poll(() => timeline).toContain(`send:${user1.id}`)
    expect(timeline.indexOf(`before-end:${reply1.id}`)).toBeLessThan(timeline.indexOf(`send:${user1.id}`))

    // Queue a second user message while turn 1 is still active.
    service.enqueueUserMessage('root', user2, { followUp: true })

    // Finish turn 1 -> triggers after-hook for turn 1 and launches queued turn 2.
    sendGates[0].resolve()
    await reading1
    service.markTurnTerminal('root', 'success', handle.turnId)

    // Queued turn 2 must also fire before-hook and wait for it before connection.send.
    await expect.poll(() => beforeInputs.length).toBe(2)
    const reply2Id = beforeInputs[1].assistantMessageId
    expect(reply2Id).not.toBe(reply1.id)
    expect(timeline).toContain(`before-start:${reply2Id}`)
    expect(timeline.includes(`send:${user2.id}`)).toBe(false)

    beforeGates[1].resolve()
    await expect.poll(() => timeline).toContain(`send:${user2.id}`)
    expect(timeline.indexOf(`before-end:${reply2Id}`)).toBeLessThan(timeline.indexOf(`send:${user2.id}`))

    sendGates[1].resolve()
    await Promise.all(queuedStreams)
    await expect.poll(() => afterInputs.length).toBe(2)

    expect(beforeInputs).toEqual([
      { timing: 'before-send', sessionId: 'root', workspacePath: '/test/repo', assistantMessageId: reply1.id },
      { timing: 'before-send', sessionId: 'root', workspacePath: '/test/repo', assistantMessageId: reply2Id }
    ])
    expect(afterInputs).toEqual([
      { sessionId: 'root', workspacePath: '/test/repo', assistantMessageId: reply1.id, status: 'completed' },
      { sessionId: 'root', workspacePath: '/test/repo', assistantMessageId: reply2Id, status: 'completed' }
    ])
  })

  it('passes workspacePath as undefined to turn hooks for system workspaces', async () => {
    dbh.db
      .insert(agentTable)
      .values({ id: 'agent', type: 'local', name: 'Local', instructions: '', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'sys-workspace', name: 'System', path: '/system/sandbox', type: 'system', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: 'sys-root', agentId: 'agent', workspaceId: 'sys-workspace', name: 'Sys', orderKey: 'a0' })
      .run()

    const user1 = messages.saveMessage({
      sessionId: 'sys-root',
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Hello' }] } }
    })
    const reply1 = messages.saveMessage({
      sessionId: 'sys-root',
      message: { role: 'assistant', status: 'pending', data: { parts: [] } }
    })

    const beforeInputs: AgentTurnBeforeInput[] = []
    const afterInputs: AgentTurnAfterInput[] = []

    const registry = new PluginRegistryService()
    await registry.registerPlugin(
      defineServerPlugin({
        id: 'fixture.turn-system-isolation',
        setup: (ctx) => {
          ctx.hooks.tap(agentTurnBeforeHook, async (input) => {
            beforeInputs.push(input)
          })
          ctx.hooks.tap(agentTurnAfterHook, async (input) => {
            afterInputs.push(input)
          })
        }
      })
    )

    const container = application.getContainer()
    vi.spyOn(application, 'getExisting').mockImplementation((name) =>
      name === 'PluginRegistryService' ? registry : container.getInstance(name)
    )

    const service = new AgentSessionRuntimeService()
    vi.spyOn(application, 'get').mockImplementation(((name: string) =>
      name === 'AiStreamManager' ? { startRuntimeTurn: vi.fn() } : container.get(name)) as typeof application.get)

    class TestConnection extends LocalConnection {
      async send(input: AgentRuntimeUserInput) {
        this.begin(input.message.id)
        this.content('ok')
        this.endContent()
        this.finish()
      }
      protected async stop() {}
    }

    const runtime = agentProviderService.createRuntimeTx(dbh.db, {
      name: 'Codex',
      settings: { enabled: true, presetId: 'codex' }
    })
    const config = agentProviderService.setAgentBindingTx(dbh.db, 'agent', { runtimeId: runtime.id, enabled: true })
    const launch = localLaunch(config, config.providerId)
    runtimeDriverRegistry.register({
      type: 'local',
      getExecutionId: () => 'runtime:agent',
      validateSession: () => {},
      connect: async () => new TestConnection('sys-root', 'agent', launch.config, launch.target)
    })

    onTestFinished(async () => {
      await service.closeSession('sys-root')
      runtimeDriverRegistry.clearForTest()
      MockApplicationUtils.resetServices()
      vi.restoreAllMocks()
    })

    const handle = service.beginTurn({
      sessionId: 'sys-root',
      topicId: 'agent-session:sys-root',
      agentId: 'agent',
      agentType: 'local',
      modelId: 'runtime:agent',
      assistantMessageId: reply1.id,
      userMessage: user1
    })

    const source = service.openTurnStream({
      sessionId: 'sys-root',
      turnId: handle.turnId,
      signal: handle.abortController.signal
    })
    await pipeMessageStream(
      source,
      handle.abortController.signal,
      { id: reply1.id, role: 'assistant' },
      () => {},
      () => {},
      () => {}
    )
    service.markTurnTerminal('sys-root', 'success', handle.turnId)

    await expect.poll(() => afterInputs.length).toBe(1)

    expect(beforeInputs).toEqual([
      { timing: 'before-send', sessionId: 'sys-root', workspacePath: undefined, assistantMessageId: reply1.id }
    ])
    expect(afterInputs).toEqual([
      { sessionId: 'sys-root', workspacePath: undefined, assistantMessageId: reply1.id, status: 'completed' }
    ])
  })
})
