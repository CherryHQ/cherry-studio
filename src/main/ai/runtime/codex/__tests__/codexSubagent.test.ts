import { describe, expect, it, vi } from 'vitest'

import { CodexSession, type CodexSessionEvent } from '@cherrystudio/agent-runtime-codex'

import { localLaunch } from '../../__tests__/fixtures/localLaunch'
import type { AgentRuntimeEvent, AgentRuntimeUserInput } from '../../types'
import { CodexSessionHost } from '../CodexSessionHost'

vi.mock('../../../agentSession/localContext', () => ({
  localContext: () => ({ id: 'local-context', runtimeKind: 'local', localProviderId: 'local-backend' }),
  localBindingMatches: () => true,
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
})
