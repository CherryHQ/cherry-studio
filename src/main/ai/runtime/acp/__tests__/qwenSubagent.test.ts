import { mkdtemp, mkdir, appendFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import type { AcpSessionNotification } from '@cherrystudio/agent-runtime-acp/v1'
import {
  createQwenAcpAdapter,
  isSafeQwenSessionId,
  sanitizeQwenCwd,
  type QwenSubagentWatcherEvent
} from '@cherrystudio/agent-runtime-qwen-acp'

import { createQwenSubagentWatcher, resolveQwenProjectsDir } from '../qwenSubagent'

describe('qwenSubagent', () => {
  it('sanitizes project cwd like Qwen CLI and rejects unsafe session ids', () => {
    expect(sanitizeQwenCwd('/repo/work/cherry-studio', 'darwin')).toBe('-repo-work-cherry-studio')
    expect(sanitizeQwenCwd('C:\\Repo\\Cherry', 'win32')).toBe('c--repo-cherry')
    expect(isSafeQwenSessionId('a0e1094a-e60f-4651-9cc3-dde2e04fd162')).toBe(true)
    expect(isSafeQwenSessionId('../escape')).toBe(false)
    expect(isSafeQwenSessionId('a/b')).toBe(false)
    expect(isSafeQwenSessionId('')).toBe(false)
  })

  it('watches Qwen subagent meta and jsonl files, upgrades generic ToolCall titles, and streams child updates', async () => {
    const projectsDir = await mkdtemp(path.join(os.tmpdir(), 'qwen-subagent-test-'))
    const cwd = '/repo/cherry-studio'
    const sessionId = 'session-qwen-1'
    const childId = 'Explore-call_sub1'
    const subagentsDir = path.join(projectsDir, sanitizeQwenCwd(cwd), 'subagents', sessionId)
    await mkdir(subagentsDir, { recursive: true })

    try {
      const notifications: AcpSessionNotification[] = []
      const adapter = createQwenAcpAdapter({ watchSubagents: createQwenSubagentWatcher(projectsDir, 20) })
      const session = adapter.bind!({
        agent: { request: vi.fn() },
        agentCapabilities: undefined,
        sessionId,
        cwd,
        currentModel: () => undefined,
        emitUpdate: (notification) => notifications.push(notification)
      })

      session.observeUpdate!({
        sessionUpdate: 'tool_call',
        toolCallId: 'call_sub1',
        title: 'ToolCall',
        name: 'tool_call',
        status: 'in_progress'
      })

      await writeFile(
        path.join(subagentsDir, `agent-${childId}.meta.json`),
        JSON.stringify({
          agentId: childId,
          agentType: 'Explore',
          description: 'Explore Cherry Studio project',
          parentSessionId: sessionId,
          toolUseId: 'call_sub1',
          parentAgentId: null,
          status: 'running'
        }),
        'utf8'
      )

      await writeFile(
        path.join(subagentsDir, `agent-${childId}.jsonl`),
        [
          JSON.stringify({
            type: 'user',
            message: { role: 'user', parts: [{ text: 'Inspect the repository layout.' }] }
          }),
          JSON.stringify({
            type: 'system',
            subtype: 'ui_telemetry',
            systemPayload: { ok: true }
          }),
          JSON.stringify({
            type: 'assistant',
            message: { role: 'model', parts: [{ text: 'Checking package.json', thought: true }] },
            usageMetadata: { promptTokenCount: 1200, candidatesTokenCount: 80, totalTokenCount: 1280 }
          }),
          JSON.stringify({
            type: 'assistant',
            message: {
              role: 'model',
              parts: [
                { functionCall: { id: 'child-fc-1', name: 'read_file', args: { file_path: '/repo/package.json' } } }
              ]
            }
          }),
          JSON.stringify({
            type: 'tool_result',
            message: {
              role: 'user',
              parts: [
                { functionResponse: { id: 'child-fc-1', name: 'read_file', response: { output: '{"name":"app"}' } } }
              ]
            }
          }),
          JSON.stringify({
            type: 'assistant',
            message: { role: 'model', parts: [{ text: 'Repository layout summary.' }] }
          })
        ].join('\n') + '\n',
        'utf8'
      )

      await vi.waitFor(() => {
        expect(
          notifications.some((n) => n.sessionId === childId && n.update.sessionUpdate === 'agent_message_chunk')
        ).toBe(true)
      })

      expect(notifications).toContainEqual({
        sessionId,
        update: {
          sessionUpdate: 'subagent_update',
          sessionId: childId,
          title: 'Explore Cherry Studio project',
          state: { state: 'running' }
        }
      })
      expect(notifications).toContainEqual({
        sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call_sub1',
          title: 'Explore: Explore Cherry Studio project',
          content: [{ type: 'session', sessionId: childId }]
        }
      })
      expect(notifications).toContainEqual(
        expect.objectContaining({
          sessionId,
          update: expect.objectContaining({
            sessionUpdate: 'session_message',
            senderSessionId: sessionId,
            recipientSessionId: childId,
            content: [{ type: 'text', text: 'Inspect the repository layout.' }]
          })
        })
      )
      expect(notifications).toContainEqual(
        expect.objectContaining({
          sessionId: childId,
          update: expect.objectContaining({
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: 'Checking package.json' }
          })
        })
      )
      expect(notifications).toContainEqual(
        expect.objectContaining({
          sessionId: childId,
          update: expect.objectContaining({
            sessionUpdate: 'tool_call',
            toolCallId: 'child-fc-1',
            name: 'read_file',
            kind: 'read',
            locations: [{ path: '/repo/package.json' }]
          })
        })
      )
      expect(notifications).toContainEqual({
        sessionId: childId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'child-fc-1',
          status: 'completed',
          rawOutput: '{"name":"app"}'
        }
      })
      expect(notifications).toContainEqual({
        sessionId: childId,
        update: { sessionUpdate: 'usage_update', used: 1280, size: 0 }
      })

      await appendFile(path.join(subagentsDir, `agent-${childId}.meta.json`), '', 'utf8')
      await writeFile(
        path.join(subagentsDir, `agent-${childId}.meta.json`),
        JSON.stringify({
          agentId: childId,
          agentType: 'Explore',
          description: 'Explore Cherry Studio project',
          parentSessionId: sessionId,
          toolUseId: 'call_sub1',
          status: 'completed'
        }),
        'utf8'
      )

      await vi.waitFor(() => {
        expect(
          notifications.some(
            (n) =>
              n.sessionId === sessionId &&
              n.update.sessionUpdate === 'subagent_update' &&
              n.update.sessionId === childId &&
              n.update.state?.state === 'idle'
          )
        ).toBe(true)
      })

      session.close!()
    } finally {
      await rm(projectsDir, { recursive: true, force: true })
    }
  })

  it('keeps surrogate pairs intact when truncating long child shell command titles', () => {
    const sessionId = 'session-qwen-unicode'
    const childId = 'Explore-call_unicode'
    const notifications: AcpSessionNotification[] = []
    let emitEvent: ((event: QwenSubagentWatcherEvent) => void) | undefined
    const adapter = createQwenAcpAdapter({
      watchSubagents: (_input, onEvent) => {
        emitEvent = onEvent
        return vi.fn()
      }
    })
    const session = adapter.bind!({
      agent: { request: vi.fn() },
      agentCapabilities: undefined,
      sessionId,
      cwd: '/repo',
      currentModel: () => undefined,
      emitUpdate: (notification) => notifications.push(notification)
    })

    session.observeUpdate!({
      sessionUpdate: 'tool_call',
      toolCallId: 'call_shell',
      title: 'ToolCall',
      name: 'tool_call',
      status: 'in_progress'
    })
    expect(emitEvent).toBeTypeOf('function')
    emitEvent!({
      kind: 'meta',
      agentId: childId,
      meta: {
        agentId: childId,
        agentType: 'Explore',
        description: 'Inspect scripts',
        parentSessionId: sessionId,
        toolUseId: 'call_shell',
        parentAgentId: null,
        status: 'running'
      }
    })

    const command = `${'a'.repeat(94)}😀tail`
    emitEvent!({
      kind: 'lines',
      agentId: childId,
      lines: [
        JSON.stringify({
          type: 'assistant',
          message: {
            role: 'model',
            parts: [{ functionCall: { id: 'child-shell-1', name: 'run_shell_command', args: { command } } }]
          }
        })
      ]
    })

    expect(notifications).toContainEqual({
      sessionId: childId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'child-shell-1',
        title: `${'a'.repeat(94)}…`,
        name: 'run_shell_command',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { command }
      }
    })
  })

  it('disables synthetic watching when Qwen emits native subagent_update and rejects unsafe session ids', () => {
    const watchMock = vi.fn(() => vi.fn())
    const adapter = createQwenAcpAdapter({ watchSubagents: watchMock })
    const notifications: AcpSessionNotification[] = []

    const unsafeSession = adapter.bind!({
      agent: { request: vi.fn() },
      agentCapabilities: undefined,
      sessionId: '../bad',
      cwd: '/repo',
      currentModel: () => undefined,
      emitUpdate: (note) => notifications.push(note)
    })
    unsafeSession.observeUpdate!({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-bad',
      title: 'ToolCall',
      name: 'tool_call'
    })
    expect(watchMock).not.toHaveBeenCalled()

    const stopWatcher = vi.fn()
    watchMock.mockReturnValueOnce(stopWatcher)
    const safeSession = adapter.bind!({
      agent: { request: vi.fn() },
      agentCapabilities: undefined,
      sessionId: 'qwen-session-1',
      cwd: '/repo',
      currentModel: () => undefined,
      emitUpdate: (note) => notifications.push(note)
    })
    safeSession.observeUpdate!({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-1',
      title: 'ToolCall',
      name: 'tool_call'
    })
    expect(watchMock).toHaveBeenCalledTimes(1)

    safeSession.observeUpdate!({
      sessionUpdate: 'subagent_update',
      sessionId: 'native-child',
      title: 'Explore',
      state: { state: 'running' }
    })
    expect(stopWatcher).toHaveBeenCalledTimes(1)
  })

  it('resolves QWEN_RUNTIME_DIR before QWEN_HOME when absolute', () => {
    const fallback = path.join(path.sep, 'home', 'user', '.qwen', 'projects')
    const absRuntime = path.join(path.sep, 'tmp', 'qwen-runtime')
    const absHome = path.join(path.sep, 'tmp', 'qwen-home')

    expect(resolveQwenProjectsDir({ QWEN_RUNTIME_DIR: absRuntime, QWEN_HOME: absHome }, fallback)).toBe(
      path.join(absRuntime, 'projects')
    )
    expect(resolveQwenProjectsDir({ QWEN_RUNTIME_DIR: 'relative/dir', QWEN_HOME: absHome }, fallback)).toBe(
      path.join(absHome, 'projects')
    )
    expect(resolveQwenProjectsDir({}, fallback)).toBe(fallback)
  })
})
