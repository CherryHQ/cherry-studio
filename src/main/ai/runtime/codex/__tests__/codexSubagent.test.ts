import { setupTestDatabase } from '@test-helpers/db'
import { describe, expect, it, vi } from 'vitest'

import { CodexSession, type CodexSessionEvent } from '@cherrystudio/agent-runtime-codex'
import { agentProviderTable } from '@data/db/schemas/agentProvider'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'

import { RootMessageProjection } from '../../../agentSession/RootMessageProjection'
import { localLaunch } from '../../__tests__/fixtures/localLaunch'
import type { AgentRuntimeEvent, AgentRuntimeUserInput } from '../../types'
import { CodexSessionHost } from '../CodexSessionHost'

vi.mock('../../../agentSession/localContext', () => ({
  localContext: () => ({ id: 'local-context', runtimeKind: 'local', localProviderId: 'local-backend' }),
  localBindingMatches: () => true,
  computeLocalAgentProfileSignature: () => '',
  bindLocalContext: (id: string, nativeThreadId: string) => ({
    id,
    runtimeKind: 'local',
    localProviderId: 'local-backend',
    nativeThreadId
  })
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory()
})

vi.mock('../codexLaunch', () => ({
  resolveCodexLaunch: async () => ({
    executable: 'codex',
    args: ['app-server'],
    env: {},
    hasExplicitOpenAiEnvOverride: false
  })
}))

vi.mock('../../../mcp/localAgentBrowserBridge', () => ({
  LOCAL_AGENT_AUTOMATION_SERVER_NAME: 'cherry-automation',
  acquireLocalAgentBrowserLease: async () => undefined
}))

describe('CodexSessionHost subagent projection', () => {
  it('emits clickable subagent task events with title and subagentType instead of model in description', async () => {
    let emitSessionEvent: ((event: CodexSessionEvent) => void) | undefined
    vi.spyOn(CodexSession, 'launch').mockImplementation(async (_launch, _options, host) => {
      emitSessionEvent = host.emit
      return {
        id: 'root-thread',
        info: {
          mode: { id: 'codex-mode', name: 'Mode', currentValue: 'workspace', options: [] },
          models: [],
          commands: [],
          supportsImages: false,
          images: false,
          supportsEffort: false
        },
        send: async () => {},
        interrupt: async () => {},
        close: async () => {}
      } as unknown as CodexSession
    })

    const launch = localLaunch({
      presetId: 'codex',
      enabled: true,
      executableOverride: 'codex',
      args: ['app-server'],
      env: {}
    })
    const connection = new CodexSessionHost('session-1', 'agent-1', launch.config, launch.target, false)
    const events: AgentRuntimeEvent[] = []
    const drained = (async () => {
      for await (const event of connection.events) events.push(event)
    })()

    try {
      await connection.start('/repo')
      await connection.send({
        message: { id: 'user-msg-1', data: { parts: [{ type: 'text', text: 'Inspect project' }] } }
      } as AgentRuntimeUserInput)

      emitSessionEvent?.({
        type: 'subagent-update',
        threadId: 'child-arch-1',
        parentToolCallId: 'call_spawn_1',
        title: 'architecture',
        model: 'gpt-6.2-sol',
        status: 'running'
      })

      emitSessionEvent?.({
        type: 'subagent-item',
        threadId: 'child-arch-1',
        complete: true,
        item: {
          id: 'child-user-1',
          type: 'userMessage',
          content: [{ type: 'text', text: 'Map main/renderer layout' }]
        }
      })

      emitSessionEvent?.({
        type: 'subagent-item',
        threadId: 'child-arch-1',
        complete: true,
        item: {
          id: 'child-cmd-1',
          type: 'commandExecution',
          command: ['/bin/zsh', '-lc', 'ls src/main'],
          cwd: '/repo',
          status: 'completed'
        }
      })

      emitSessionEvent?.({
        type: 'subagent-item',
        threadId: 'child-arch-1',
        complete: true,
        item: {
          id: 'child-msg-1',
          type: 'agentMessage',
          text: 'Main process lives under src/main.'
        }
      })

      emitSessionEvent?.({
        type: 'subagent-update',
        threadId: 'child-arch-1',
        parentToolCallId: 'call_spawn_1',
        title: 'architecture',
        model: 'gpt-6.2-sol',
        status: 'completed',
        message: 'Done mapping.'
      })

      emitSessionEvent?.({ type: 'finished', reason: 'stop' })

      await vi.waitFor(() => {
        expect(events.some((event) => event.type === 'turn-complete')).toBe(true)
      })

      const taskEvents = events
        .filter(
          (event): event is Extract<AgentRuntimeEvent, { type: 'background-task-event' }> =>
            event.type === 'background-task-event'
        )
        .map((event) => event.data)

      expect(taskEvents[0]).toMatchObject({
        taskId: 'child-arch-1',
        taskType: 'subagent',
        toolUseId: 'call_spawn_1',
        title: 'architecture',
        subagentType: 'gpt-6.2-sol',
        status: 'in_progress'
      })
      expect(taskEvents[0]).not.toHaveProperty('description')
      expect(taskEvents.at(-1)).toMatchObject({
        taskId: 'child-arch-1',
        toolUseId: 'call_spawn_1',
        title: 'architecture',
        subagentType: 'gpt-6.2-sol',
        status: 'completed'
      })
      expect(taskEvents.at(-1)?.activeText).toBeUndefined()

      expect(
        events.some(
          (event) =>
            event.type === 'background-tasks' &&
            event.tasks.some(
              (task) =>
                task.id === 'child-arch-1' && task.toolCallId === 'call_spawn_1' && task.description === 'architecture'
            )
        )
      ).toBe(true)

      expect(
        events.some(
          (event) =>
            event.type === 'message-projection' &&
            event.toolOwner?.toolCallId === 'call_spawn_1' &&
            event.toolOwner.detached === true
        )
      ).toBe(true)

      const childPuts = events.flatMap((event) => (event.type === 'message.parts' ? [...event.changes] : []))
      expect(
        childPuts.some(
          (edit) =>
            edit.type === 'put' &&
            edit.value.type === 'dynamic-tool' &&
            edit.value.toolCallId === 'child-arch-1:child-cmd-1' &&
            edit.value.state === 'output-available'
        )
      ).toBe(true)
    } finally {
      await connection.close()
      await drained
      vi.restoreAllMocks()
    }
  })

  it('keeps surrogate pairs intact when a subagent task title is truncated from its prompt', async () => {
    let emitSessionEvent: ((event: CodexSessionEvent) => void) | undefined
    vi.spyOn(CodexSession, 'launch').mockImplementation(async (_launch, _options, host) => {
      emitSessionEvent = host.emit
      return {
        id: 'root-thread',
        info: {
          mode: { id: 'codex-mode', name: 'Mode', currentValue: 'workspace', options: [] },
          models: [],
          commands: [],
          supportsImages: false,
          images: false,
          supportsEffort: false
        },
        send: async () => {},
        interrupt: async () => {},
        close: async () => {}
      } as unknown as CodexSession
    })

    const launch = localLaunch({
      presetId: 'codex',
      enabled: true,
      executableOverride: 'codex',
      args: ['app-server'],
      env: {}
    })
    const connection = new CodexSessionHost('session-1', 'agent-1', launch.config, launch.target, false)
    const events: AgentRuntimeEvent[] = []
    const drained = (async () => {
      for await (const event of connection.events) events.push(event)
    })()

    try {
      await connection.start('/repo')
      await connection.send({
        message: { id: 'user-msg-1', data: { parts: [{ type: 'text', text: 'Inspect project' }] } }
      } as AgentRuntimeUserInput)

      emitSessionEvent?.({
        type: 'subagent-update',
        threadId: 'child-prompt-1',
        parentToolCallId: 'call_spawn_prompt',
        prompt: `${'a'.repeat(94)}😀tail`,
        status: 'running'
      })

      emitSessionEvent?.({ type: 'finished', reason: 'stop' })

      await vi.waitFor(() => {
        expect(events.some((event) => event.type === 'turn-complete')).toBe(true)
      })

      const taskEvents = events
        .filter(
          (event): event is Extract<AgentRuntimeEvent, { type: 'background-task-event' }> =>
            event.type === 'background-task-event' && event.data.taskId === 'child-prompt-1'
        )
        .map((event) => event.data)

      expect(taskEvents[0]?.title).toBe(`${'a'.repeat(94)}…`)
      expect(taskEvents[0]?.title).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/)
    } finally {
      await connection.close()
      await drained
      vi.restoreAllMocks()
    }
  })
})

describe('CodexSessionHost subAgentActivity runtime projection', () => {
  const dbh = setupTestDatabase()

  it('persists subAgentActivity owner and detached child transcript through RootMessageProjection', async () => {
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'ws-1', name: 'Work', type: 'user', path: '/repo', orderKey: 'a0' })
      .run()
    dbh.db.insert(agentProviderTable).values({ id: 'provider-1', presetId: 'codex' }).run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: 'session-1', workspaceId: 'ws-1', name: 'Root', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionContextTable)
      .values({
        id: 'local-context',
        sessionId: 'session-1',
        runtimeKind: 'local',
        localProviderId: 'provider-1',
        status: 'active',
        nativeThreadId: 'root-thread'
      })
      .run()

    const userMsg = messages.saveMessage({
      sessionId: 'session-1',
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Go' }] } }
    })
    const reply = messages.saveMessage({
      sessionId: 'session-1',
      parentId: userMsg.id,
      message: { role: 'assistant', status: 'pending', data: { parts: [] } }
    })
    const projection = new RootMessageProjection('local-context', { lastPos: 0 })

    let emitSessionEvent: ((event: CodexSessionEvent) => void) | undefined
    vi.spyOn(CodexSession, 'launch').mockImplementation(async (_launch, _options, host) => {
      emitSessionEvent = host.emit
      return {
        id: 'root-thread',
        info: {
          mode: { id: 'codex-mode', name: 'Mode', currentValue: 'workspace', options: [] },
          models: [],
          commands: [],
          supportsImages: false,
          images: false,
          supportsEffort: false
        },
        send: async () => {},
        interrupt: async () => {},
        close: async () => {}
      } as unknown as CodexSession
    })

    const launch = localLaunch({
      presetId: 'codex',
      enabled: true,
      executableOverride: 'codex',
      args: ['app-server'],
      env: {}
    })
    const connection = new CodexSessionHost('session-1', 'agent-1', launch.config, launch.target, false)
    const events: AgentRuntimeEvent[] = []
    const drained = (async () => {
      for await (const event of connection.events) events.push(event)
    })()

    try {
      await connection.start('/repo')
      await connection.send({
        message: { id: userMsg.id, data: { parts: [{ type: 'text', text: 'Inspect project' }] } }
      } as AgentRuntimeUserInput)

      // Exact multi_agent_v2 sequence emitted by CodexSession.observeSubAgentActivity without collabAgentToolCall.
      const subActivityItem = {
        type: 'subAgentActivity',
        id: 'call_spawn_arch',
        kind: 'started',
        agentThreadId: 'child-arch-1',
        agentPath: '/root/architecture',
        model: 'gpt-6.2-sol'
      }
      emitSessionEvent?.({
        type: 'tool',
        itemId: 'call_spawn_arch',
        name: 'subAgentActivity',
        input: subActivityItem
      })
      emitSessionEvent?.({
        type: 'subagent-update',
        threadId: 'child-arch-1',
        parentToolCallId: 'call_spawn_arch',
        title: 'architecture',
        model: 'gpt-6.2-sol',
        status: 'running'
      })
      emitSessionEvent?.({
        type: 'subagent-item',
        threadId: 'child-arch-1',
        complete: true,
        item: {
          id: 'child-user-1',
          type: 'userMessage',
          content: [{ type: 'text', text: 'Map main/renderer layout' }]
        }
      })
      emitSessionEvent?.({
        type: 'subagent-item',
        threadId: 'child-arch-1',
        complete: true,
        item: {
          id: 'child-cmd-1',
          type: 'commandExecution',
          command: ['/bin/zsh', '-lc', 'ls src/main'],
          cwd: '/repo',
          status: 'completed'
        }
      })
      emitSessionEvent?.({
        type: 'subagent-item',
        threadId: 'child-arch-1',
        complete: true,
        item: {
          id: 'child-msg-1',
          type: 'agentMessage',
          text: 'Main process lives under src/main.'
        }
      })
      emitSessionEvent?.({
        type: 'subagent-update',
        threadId: 'child-arch-1',
        parentToolCallId: 'call_spawn_arch',
        title: 'architecture',
        model: 'gpt-6.2-sol',
        status: 'completed',
        message: 'Done mapping.'
      })
      emitSessionEvent?.({
        type: 'tool-result',
        itemId: 'call_spawn_arch',
        output: { ...subActivityItem, kind: 'completed', title: 'architecture', status: 'completed' },
        failed: false
      })
      emitSessionEvent?.({ type: 'finished', reason: 'stop' })

      await vi.waitFor(() => {
        expect(events.some((event) => event.type === 'turn-complete')).toBe(true)
      })

      // Apply the same AgentSessionRuntimeService projection rules (including detached toolOwner check).
      for (const event of events) {
        if (event.type === 'message-projection') {
          const owner = event.toolOwner && projection.toolCallMessageId(event.toolOwner.toolCallId)
          if (event.toolOwner?.detached && !owner) continue
          projection.accept(event.projection, owner ?? reply.id)
        } else if (
          event.type === 'message.text-open' ||
          event.type === 'message.text-append' ||
          event.type === 'message.text-finish' ||
          event.type === 'message.parts' ||
          event.type === 'message.tool-output'
        ) {
          projection.changePart(event)
        }
      }

      const body = projection.partBody(reply.id)
      if (!body) throw new Error('Expected projected part body')
      messages.replaceMessageParts('session-1', reply.id, body, projection.checkpoint())

      const persisted = messages.getSessionMessage('session-1', reply.id).data.parts
      expect(persisted).toContainEqual(
        expect.objectContaining({
          type: 'dynamic-tool',
          toolCallId: 'call_spawn_arch',
          toolName: 'subAgentActivity',
          state: 'output-available'
        })
      )
      expect(persisted).toContainEqual(
        expect.objectContaining({
          type: 'text',
          text: 'Map main/renderer layout',
          providerMetadata: {
            cherry: {
              parentToolCallId: 'call_spawn_arch',
              subagentMessage: expect.objectContaining({
                senderSessionId: 'root-thread',
                recipientSessionId: 'child-arch-1'
              })
            }
          }
        })
      )
      expect(persisted).toContainEqual(
        expect.objectContaining({
          type: 'dynamic-tool',
          toolCallId: 'child-arch-1:child-cmd-1',
          state: 'output-available',
          callProviderMetadata: { cherry: expect.objectContaining({ parentToolCallId: 'call_spawn_arch' }) }
        })
      )
      expect(persisted).toContainEqual(
        expect.objectContaining({
          type: 'text',
          text: 'Main process lives under src/main.',
          providerMetadata: { cherry: { parentToolCallId: 'call_spawn_arch' } }
        })
      )
    } finally {
      await connection.close()
      await drained
      vi.restoreAllMocks()
    }
  })

  it('keeps detached commandExecution alive across turns in background-tasks and background-work-state, updating original tool part on completion', async () => {
    let emitSessionEvent: ((event: CodexSessionEvent) => void) | undefined
    vi.spyOn(CodexSession, 'launch').mockImplementation(async (_launch, _options, host) => {
      emitSessionEvent = host.emit
      return {
        id: 'root-thread',
        info: {
          mode: { id: 'codex-mode', name: 'Mode', currentValue: 'workspace', options: [] },
          models: [],
          commands: [],
          supportsImages: false,
          images: false,
          supportsEffort: false
        },
        send: async () => {},
        interrupt: async () => {},
        close: async () => {}
      } as unknown as CodexSession
    })

    const launch = localLaunch({
      presetId: 'codex',
      enabled: true,
      executableOverride: 'codex',
      args: ['app-server'],
      env: {}
    })
    const connection = new CodexSessionHost('session-1', 'agent-1', launch.config, launch.target, false)
    const events: AgentRuntimeEvent[] = []
    const drained = (async () => {
      for await (const event of connection.events) events.push(event)
    })()

    try {
      await connection.start('/repo')
      await connection.send({
        message: { id: 'user-msg-1', data: { parts: [{ type: 'text', text: 'Run bg shell' }] } }
      } as AgentRuntimeUserInput)

      emitSessionEvent?.({
        type: 'tool',
        itemId: 'cmd-detach-1',
        name: 'commandExecution',
        input: { id: 'cmd-detach-1', type: 'commandExecution', command: ['/bin/zsh', '-lc', 'sleep 30'], cwd: '/repo' }
      })
      emitSessionEvent?.({ type: 'finished', reason: 'stop' })

      await vi.waitFor(() => {
        expect(events).toContainEqual({
          type: 'background-tasks',
          tasks: [{ id: 'cmd-detach-1', type: 'local_bash', description: 'sleep 30', toolCallId: 'cmd-detach-1' }]
        })
        expect(events).toContainEqual({
          type: 'background-task-event',
          data: {
            event: 'started',
            taskId: 'cmd-detach-1',
            toolUseId: 'cmd-detach-1',
            taskType: 'local_bash',
            title: 'sleep 30',
            activeText: 'sleep 30',
            status: 'in_progress',
            isBackgrounded: true,
            canStop: false
          }
        })
        expect(events).toContainEqual({
          type: 'background-work-state',
          active: true,
          awaitingReply: false
        })
      })

      await connection.send({
        message: { id: 'user-msg-2', data: { parts: [{ type: 'text', text: 'Next question' }] } }
      } as AgentRuntimeUserInput)
      emitSessionEvent?.({ type: 'finished', reason: 'stop' })
      expect(events.filter((e) => e.type === 'background-tasks').at(-1)).toEqual({
        type: 'background-tasks',
        tasks: [{ id: 'cmd-detach-1', type: 'local_bash', description: 'sleep 30', toolCallId: 'cmd-detach-1' }]
      })

      emitSessionEvent?.({ type: 'tool-output-delta', itemId: 'cmd-detach-1', delta: 'DONE_OK\n' })
      emitSessionEvent?.({
        type: 'tool-result',
        itemId: 'cmd-detach-1',
        output: {
          id: 'cmd-detach-1',
          type: 'commandExecution',
          command: ['/bin/zsh', '-lc', 'sleep 30'],
          status: 'completed',
          exitCode: 0,
          aggregatedOutput: 'DONE_OK\n'
        },
        failed: false
      })

      await vi.waitFor(() => {
        expect(events.filter((e) => e.type === 'background-tasks').at(-1)).toEqual({
          type: 'background-tasks',
          tasks: []
        })
        expect(events).toContainEqual({
          type: 'background-task-event',
          data: {
            event: 'notification',
            taskId: 'cmd-detach-1',
            toolUseId: 'cmd-detach-1',
            taskType: 'local_bash',
            title: 'sleep 30',
            status: 'completed',
            isBackgrounded: true,
            canStop: false
          }
        })
        expect(events.filter((e) => e.type === 'background-work-state').at(-1)).toEqual({
          type: 'background-work-state',
          active: false,
          awaitingReply: false
        })
      })

      const latePut = events.findLast(
        (event): event is Extract<AgentRuntimeEvent, { type: 'message.parts' }> =>
          event.type === 'message.parts' &&
          event.changes.some(
            (change) =>
              change.type === 'put' && change.value.type === 'dynamic-tool' && change.value.state === 'output-available'
          )
      )
      expect(latePut?.changes[0]).toMatchObject({
        type: 'put',
        value: {
          type: 'dynamic-tool',
          toolCallId: 'cmd-detach-1',
          state: 'output-available'
        }
      })
    } finally {
      await connection.close()
      await drained
      vi.restoreAllMocks()
    }
  })
})
