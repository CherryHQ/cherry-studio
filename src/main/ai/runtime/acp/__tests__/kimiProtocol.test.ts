import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'

import { describe, expect, it, vi } from 'vitest'

import { runtimeId } from '@cherrystudio/agent-runtime'
import {
  connectAcpStdio,
  type AcpSessionEvents,
  type AcpSessionNotification,
  type AcpSessionUpdate,
  type AcpSubagentUpdate
} from '@cherrystudio/agent-runtime-acp/v1'
import { KimiSubagentBridge, createKimiAcpAdapter } from '@cherrystudio/agent-runtime-kimi-acp'

import { createKimiSubagentWatcher, resolveKimiHome } from '../kimiSubagent'

describe('kimiProtocol', () => {
  it('resolves KIMI_CODE_HOME with fallback', () => {
    expect(resolveKimiHome({ KIMI_CODE_HOME: '/custom/kimi' }, '/default/.kimi-code')).toBe('/custom/kimi')
    expect(resolveKimiHome({}, '/default/.kimi-code')).toBe('/default/.kimi-code')
  })

  it('watches real main and parallel child wire.jsonl files, links parent tool calls, and streams child updates', async () => {
    const kimiHome = await mkdtemp(path.join(os.tmpdir(), 'cherry-kimi-home-'))
    const sessionId = 'session_11111111-1111-4111-8111-111111111111'
    const sessionDir = path.join(kimiHome, 'sessions', 'wd_repo_123456', sessionId)
    const mainDir = path.join(sessionDir, 'agents', 'main')
    const agent0Dir = path.join(sessionDir, 'agents', 'agent-0')
    const agent1Dir = path.join(sessionDir, 'agents', 'agent-1')

    try {
      await mkdir(mainDir, { recursive: true })
      await mkdir(agent0Dir, { recursive: true })
      await mkdir(agent1Dir, { recursive: true })

      await writeFile(
        path.join(kimiHome, 'session_index.jsonl'),
        JSON.stringify({ sessionId, sessionDir, workDir: '/repo' }) + '\n'
      )

      const notifications: AcpSessionNotification[] = []
      const adapter = createKimiAcpAdapter({ watchSubagents: createKimiSubagentWatcher(kimiHome, 30) })
      const session = adapter.bind!({
        agent: { request: vi.fn() },
        agentCapabilities: undefined,
        sessionId,
        currentModel: () => 'kimi-code/k3',
        emitUpdate: (note) => notifications.push(note)
      })

      expect(session.describeCommand?.({ name: 'skill:my-skill', description: 'Run skill' })).toEqual({ skill: true })
      expect(session.postSettleContinuation).toBe(true)

      // Both parallel Agent calls share identical generic titles/descriptions.
      session.observeUpdate!({
        sessionUpdate: 'tool_call',
        toolCallId: '0:tool_parent_0',
        title: 'Agent',
        kind: 'other',
        status: 'in_progress',
        rawInput: { prompt: 'Inspect repo A', subagent_type: 'explore' }
      })
      session.observeUpdate!({
        sessionUpdate: 'tool_call',
        toolCallId: '0:tool_parent_1',
        title: 'Agent',
        kind: 'other',
        status: 'in_progress',
        rawInput: { prompt: 'Inspect repo B', subagent_type: 'coder' }
      })

      await writeFile(
        path.join(mainDir, 'wire.jsonl'),
        [
          JSON.stringify({
            type: 'subagent.spawned',
            subagentId: 'agent-0',
            subagentName: 'explore',
            parentToolCallId: 'tool_parent_0',
            parentAgentId: 'main',
            description: 'Inspect module',
            model: 'kimi-code/k3'
          }),
          JSON.stringify({ type: 'subagent.started', subagentId: 'agent-0' }),
          JSON.stringify({
            type: 'subagent.spawned',
            subagentId: 'agent-1',
            subagentName: 'coder',
            parentToolCallId: 'tool_parent_1',
            parentAgentId: 'main',
            description: 'Inspect module',
            model: 'kimi-code/k3'
          })
        ].join('\n') + '\n'
      )

      await writeFile(
        path.join(agent0Dir, 'wire.jsonl'),
        [
          JSON.stringify({
            type: 'turn.prompt',
            input: [{ type: 'text', text: 'Inspect repo A' }]
          }),
          JSON.stringify({
            type: 'context.append_loop_event',
            event: { type: 'content.part', part: { type: 'think', think: 'Checking README...' } }
          }),
          JSON.stringify({
            type: 'context.append_loop_event',
            event: {
              type: 'tool.call',
              toolCallId: 'child_read_1',
              name: 'Read',
              args: { path: '/repo/README.md' }
            }
          }),
          JSON.stringify({
            type: 'context.append_loop_event',
            event: {
              type: 'tool.result',
              toolCallId: 'child_read_1',
              result: { output: 'README contents', isError: false }
            }
          }),
          JSON.stringify({
            type: 'context.append_loop_event',
            event: { type: 'content.part', part: { type: 'text', text: 'Found README' } }
          }),
          JSON.stringify({
            type: 'usage.record',
            usage: { inputOther: 1000, output: 200, inputCacheRead: 500, inputCacheCreation: 0 }
          })
        ].join('\n') + '\n'
      )

      const child0Id = `${sessionId}:agent-0`
      const child1Id = `${sessionId}:agent-1`

      await vi.waitFor(() => {
        expect(notifications).toContainEqual({
          sessionId,
          update: {
            sessionUpdate: 'subagent_update',
            sessionId: child0Id,
            title: 'Inspect module',
            description: 'explore · kimi-code/k3',
            state: { state: 'running' }
          }
        })
        expect(notifications).toContainEqual({
          sessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: '0:tool_parent_0',
            title: 'Inspect module',
            content: [{ type: 'session', sessionId: child0Id }]
          }
        })
        expect(notifications).toContainEqual({
          sessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: '0:tool_parent_1',
            title: 'Inspect module',
            content: [{ type: 'session', sessionId: child1Id }]
          }
        })
        expect(notifications).toContainEqual({
          sessionId: child0Id,
          update: expect.objectContaining({
            sessionUpdate: 'tool_call_update',
            toolCallId: 'child_read_1',
            status: 'completed',
            rawOutput: 'README contents'
          })
        })
      })

      expect(notifications).toContainEqual({
        sessionId: child0Id,
        update: expect.objectContaining({
          sessionUpdate: 'tool_call',
          toolCallId: 'child_read_1',
          kind: 'read',
          locations: [{ path: '/repo/README.md' }]
        })
      })
      expect(notifications).toContainEqual({
        sessionId: child0Id,
        update: { sessionUpdate: 'usage_update', used: 1700, size: 0 }
      })
      expect(notifications).toContainEqual({
        sessionId,
        update: expect.objectContaining({
          sessionUpdate: 'session_message',
          senderSessionId: sessionId,
          recipientSessionId: child0Id,
          content: [{ type: 'text', text: 'Inspect repo A' }]
        })
      })

      await writeFile(
        path.join(mainDir, 'wire.jsonl'),
        [
          JSON.stringify({
            type: 'subagent.completed',
            subagentId: 'agent-0',
            resultSummary: 'Repo A summary'
          }),
          JSON.stringify({
            type: 'subagent.failed',
            subagentId: 'agent-1',
            error: 'Subagent B errored'
          })
        ].join('\n') + '\n',
        { flag: 'a' }
      )

      await vi.waitFor(() => {
        expect(notifications).toContainEqual({
          sessionId,
          update: {
            sessionUpdate: 'subagent_update',
            sessionId: child0Id,
            title: 'Inspect module',
            description: 'explore · kimi-code/k3',
            state: { state: 'idle', stopReason: 'end_turn' }
          }
        })
        expect(notifications).toContainEqual({
          sessionId,
          update: {
            sessionUpdate: 'subagent_update',
            sessionId: child1Id,
            title: 'Inspect module',
            description: 'coder · kimi-code/k3',
            state: { state: 'idle', stopReason: 'refusal' }
          }
        })
      })

      expect(notifications).toContainEqual({
        sessionId,
        update: expect.objectContaining({
          sessionUpdate: 'session_message',
          senderSessionId: child0Id,
          recipientSessionId: sessionId,
          content: [{ type: 'text', text: 'Repo A summary' }]
        })
      })

      session.close!()
    } finally {
      await rm(kimiHome, { recursive: true, force: true })
    }
  })

  it('falls back to scanning sessions directory when session_index.jsonl lacks the session yet', async () => {
    const kimiHome = await mkdtemp(path.join(os.tmpdir(), 'cherry-kimi-fallback-'))
    const sessionId = 'session_22222222-2222-4222-8222-222222222222'
    const mainDir = path.join(kimiHome, 'sessions', 'wd_demo_abcdef012345', sessionId, 'agents', 'main')

    try {
      await mkdir(mainDir, { recursive: true })
      await writeFile(
        path.join(mainDir, 'wire.jsonl'),
        JSON.stringify({
          type: 'subagent.spawned',
          subagentId: 'agent-0',
          subagentName: 'explore',
          parentToolCallId: 'raw_tc_1',
          description: 'Fallback lookup'
        }) + '\n'
      )

      const notifications: AcpSessionNotification[] = []
      const bridge = new KimiSubagentBridge(
        sessionId,
        (note) => notifications.push(note),
        createKimiSubagentWatcher(kimiHome, 25)
      )
      bridge.observeUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: '0:raw_tc_1',
        title: 'Agent',
        kind: 'other',
        status: 'in_progress'
      })

      await vi.waitFor(() => {
        expect(notifications).toContainEqual({
          sessionId,
          update: expect.objectContaining({
            sessionUpdate: 'subagent_update',
            sessionId: `${sessionId}:agent-0`,
            title: 'Fallback lookup',
            state: { state: 'running' }
          })
        })
      })
      bridge.close()
    } finally {
      await rm(kimiHome, { recursive: true, force: true })
    }
  })

  it('keeps surrogate pairs intact when truncating long child tool titles', async () => {
    const kimiHome = await mkdtemp(path.join(os.tmpdir(), 'cherry-kimi-surrogate-'))
    const sessionId = 'session_33333333-3333-4333-8333-333333333333'
    const sessionDir = path.join(kimiHome, 'sessions', 'wd_demo_abcdef012345', sessionId)
    const mainDir = path.join(sessionDir, 'agents', 'main')
    const agentDir = path.join(sessionDir, 'agents', 'agent-0')

    try {
      await mkdir(mainDir, { recursive: true })
      await mkdir(agentDir, { recursive: true })
      await writeFile(
        path.join(mainDir, 'wire.jsonl'),
        JSON.stringify({
          type: 'subagent.spawned',
          subagentId: 'agent-0',
          subagentName: 'explore',
          parentToolCallId: 'raw_tc_1',
          description: 'Long command'
        }) + '\n'
      )
      await writeFile(
        path.join(agentDir, 'wire.jsonl'),
        JSON.stringify({
          type: 'context.append_loop_event',
          event: {
            type: 'tool.call',
            toolCallId: 'child_bash_1',
            name: 'Bash',
            args: { command: `${'a'.repeat(94)}😀tail` }
          }
        }) + '\n'
      )

      const notifications: AcpSessionNotification[] = []
      const bridge = new KimiSubagentBridge(
        sessionId,
        (note) => notifications.push(note),
        createKimiSubagentWatcher(kimiHome, 25)
      )
      bridge.observeUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: '0:raw_tc_1',
        title: 'Agent',
        kind: 'other',
        status: 'in_progress'
      })

      await vi.waitFor(() => {
        expect(notifications).toContainEqual({
          sessionId: `${sessionId}:agent-0`,
          update: expect.objectContaining({
            sessionUpdate: 'tool_call',
            toolCallId: 'child_bash_1',
            title: `${'a'.repeat(94)}…`
          })
        })
      })
      bridge.close()
    } finally {
      await rm(kimiHome, { recursive: true, force: true })
    }
  })

  it('rejects unsafe sessionIds and disables watching when native subagent_update arrives', () => {
    const watchMock = vi.fn(() => vi.fn())
    const adapter = createKimiAcpAdapter({ watchSubagents: watchMock })

    const unsafe = adapter.bind!({
      agent: { request: vi.fn() },
      agentCapabilities: undefined,
      sessionId: '../escape',
      currentModel: () => undefined,
      emitUpdate: () => {}
    })
    unsafe.observeUpdate!({
      sessionUpdate: 'tool_call',
      toolCallId: '0:tc-1',
      title: 'Agent',
      kind: 'other'
    })
    expect(watchMock).not.toHaveBeenCalled()

    const stopFn = vi.fn()
    watchMock.mockReturnValueOnce(stopFn)
    const safe = adapter.bind!({
      agent: { request: vi.fn() },
      agentCapabilities: undefined,
      sessionId: 'session_33333333-3333-4333-8333-333333333333',
      currentModel: () => undefined,
      emitUpdate: () => {}
    })
    safe.observeUpdate!({
      sessionUpdate: 'tool_call',
      toolCallId: '0:tc-1',
      title: 'Agent',
      kind: 'other'
    })
    expect(watchMock).toHaveBeenCalledTimes(1)

    safe.observeUpdate!({
      sessionUpdate: 'subagent_update',
      sessionId: 'native-child',
      state: { state: 'running' }
    })
    expect(stopFn).toHaveBeenCalledTimes(1)
  })

  it('delivers bridged Kimi subagent updates through connectAcpStdio runtime', async () => {
    const kimiHome = await mkdtemp(path.join(os.tmpdir(), 'cherry-kimi-stdio-'))
    const sessionId = 'session_44444444-4444-4444-8444-444444444444'
    const sessionDir = path.join(kimiHome, 'sessions', 'wd_repo_999', sessionId)
    const mainDir = path.join(sessionDir, 'agents', 'main')
    const agent0Dir = path.join(sessionDir, 'agents', 'agent-0')
    await mkdir(mainDir, { recursive: true })
    await mkdir(agent0Dir, { recursive: true })

    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const emit = (frame: object) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
    const notify = (update: object) => emit({ method: 'session/update', params: { sessionId, update } })
    const prompts: Array<string | number> = []

    stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().trim().split('\n')) {
        if (!line) continue
        const msg = JSON.parse(line) as { id?: string | number; method?: string }
        if (msg.method === 'initialize' && msg.id != null) {
          emit({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })
        } else if (msg.method === 'session/new' && msg.id != null) {
          emit({ id: msg.id, result: { sessionId } })
        } else if (msg.method === 'session/prompt' && msg.id != null) {
          prompts.push(msg.id)
        }
      }
    })

    const subagents: AcpSubagentUpdate[] = []
    const childUpdates: Array<{ sessionId: string; update: AcpSessionUpdate }> = []
    const events: AcpSessionEvents = {
      opened() {},
      subagent(update) {
        subagents.push(update)
      },
      subagentUpdate(childId, update) {
        childUpdates.push({ sessionId: childId, update })
      },
      content() {},
      tool() {},
      plan() {},
      title() {},
      notice() {},
      usage() {},
      commands() {},
      options() {},
      compaction() {}
    }

    const client = connectAcpStdio(stdin, stdout, {
      clientInfo: { name: 'cherry-studio', version: '2.0.0' },
      backendId: runtimeId<'backend'>('kimi'),
      closeAndJoin: async () => {
        stdin.destroy()
        stdout.destroy()
      },
      report: (error) => {
        throw error instanceof Error ? error : new Error(String(error))
      },
      callbacks: {},
      events,
      harness: createKimiAcpAdapter({ watchSubagents: createKimiSubagentWatcher(kimiHome, 30) })
    })

    try {
      const handle = await (await client.initialize()).create({ cwd: '/repo', mcpServers: [] }, async () => {})
      const p1 = handle.acp.runPrompt({
        inputId: runtimeId<'input'>('t-kimi'),
        content: [{ type: 'text', text: 'Inspect repo with subagent' }]
      })
      await vi.waitFor(() => expect(prompts).toHaveLength(1))

      notify({
        sessionUpdate: 'tool_call',
        toolCallId: '0:tool_sub_1',
        title: 'Agent',
        kind: 'other',
        status: 'in_progress'
      })

      await writeFile(
        path.join(mainDir, 'wire.jsonl'),
        JSON.stringify({
          type: 'subagent.spawned',
          subagentId: 'agent-0',
          subagentName: 'explore',
          parentToolCallId: 'tool_sub_1',
          description: 'Explore architecture'
        }) + '\n'
      )
      await writeFile(
        path.join(agent0Dir, 'wire.jsonl'),
        JSON.stringify({
          type: 'context.append_loop_event',
          event: { type: 'content.part', part: { type: 'text', text: 'Inspecting package.json' } }
        }) + '\n'
      )

      const childSessionId = `${sessionId}:agent-0`
      await vi.waitFor(() => {
        expect(subagents).toContainEqual({
          sessionUpdate: 'subagent_update',
          sessionId: childSessionId,
          title: 'Explore architecture',
          description: 'explore',
          state: { state: 'running' }
        })
        expect(childUpdates).toContainEqual({
          sessionId: childSessionId,
          update: expect.objectContaining({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Inspecting package.json' }
          })
        })
      })

      emit({ id: prompts[0], result: { stopReason: 'end_turn' } })
      await p1
    } finally {
      await client.shutdown()
      await rm(kimiHome, { recursive: true, force: true })
    }
  })
})
