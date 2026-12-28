import { mkdtemp, mkdir, rm, appendFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'

import { describe, expect, it, vi } from 'vitest'

import { runtimeId } from '@cherrystudio/agent-runtime'
import {
  connectAcpStdio,
  mapAcpPermissionOptions,
  type AcpSessionNotification
} from '@cherrystudio/agent-runtime-acp/v1'
import {
  antigravityPreset,
  AntigravitySubagentBridge,
  type AntigravitySwarmEvent,
  createAntigravityAdapter,
  readAntigravitySubscriptionUsage
} from '@cherrystudio/agent-runtime-antigravity-acp'
import type { SpawnStdio, StdioProcess } from '@cherrystudio/agent-runtime/stdio'

import { readAntigravityCheckpoint } from '../antigravityCheckpoint'
import { createAntigravitySwarmWatcher, createAntigravityTranscriptWatcher } from '../antigravitySubagent'

const { describePermissionOption, permissionQuestion } = antigravityPreset.protocol

describe('antigravityProtocol', () => {
  it('waits for a recognized terminal receipt after an unknown compaction status', async () => {
    const session = antigravityPreset.protocol.bind!({
      agent: { request: vi.fn().mockResolvedValue({ stopReason: 'end_turn' }) },
      agentCapabilities: undefined,
      sessionId: 'session',
      currentModel: () => undefined
    })
    session.observeUpdate!({
      sessionUpdate: 'available_commands_update',
      availableCommands: [{ name: 'compact', description: 'Compact context' }]
    })
    const compacted = session.compact!()
    session.observeUpdate!({ sessionUpdate: 'compaction_update', compactionId: 'compact-1', status: 'queued' })
    session.observeUpdate!({
      sessionUpdate: 'compaction_update',
      compactionId: 'compact-1',
      status: 'completed',
      summary: [{ type: 'text', text: 'Continuation summary.' }]
    })

    await expect(compacted).resolves.toEqual({ status: 'confirmed', value: { summary: 'Continuation summary.' } })
  })

  it('attributes a native checkpoint only to the new bare /compact in the matching conversation', () => {
    // Uses the Antigravity 1.5 SQLite schema and synthetic conversation payloads.
    const filename = fileURLToPath(new URL('../../__tests__/fixtures/antigravity-checkpoint.sqlite', import.meta.url))
    const sessionId = 'a1234261-e89b-12d3-a456-426614174000'
    expect(readAntigravityCheckpoint(filename, sessionId)).toEqual({ index: 5 })
    expect(readAntigravityCheckpoint(filename, sessionId, 1)).toEqual({ index: 3, summary: 'Continuation fixture.' })
    expect(readAntigravityCheckpoint(filename, sessionId, 3)).toBeUndefined()
    expect(readAntigravityCheckpoint(filename, sessionId, 5)).toBeUndefined()
    expect(readAntigravityCheckpoint(filename, 'another-session', 1)).toBeUndefined()
  })

  it('keeps Antigravity always approval scoped to the current session', () => {
    const withWarning = mapAcpPermissionOptions(
      [
        { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
        {
          optionId: 'always',
          name: 'Always Allow',
          kind: 'allow_always',
          _meta: { 'agy.security.warning': { message: 'Allows shell commands in this thread.' } }
        }
      ],
      describePermissionOption
    )
    expect(withWarning).toEqual([
      { optionId: 'once', decision: 'accept', label: 'allow_once', name: 'Allow once' },
      {
        optionId: 'always',
        decision: 'acceptForSession',
        label: 'allow_session',
        name: 'Always Allow',
        warning: 'Allows shell commands in this thread.'
      }
    ])

    const generic = mapAcpPermissionOptions([
      { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
      { optionId: 'session', name: 'Allow for session', kind: 'allow_always' }
    ])
    expect(generic).toEqual([
      { optionId: 'always', decision: 'acceptAlways', label: 'allow_always', name: 'Always allow' },
      { optionId: 'session', decision: 'acceptForSession', label: 'allow_session', name: 'Allow for session' }
    ])
  })

  it('routes interaction_* permission requests as AskUserQuestion and resolves the chosen optionId', () => {
    const request = {
      sessionId: 'session',
      toolCall: { toolCallId: 'interaction_1', title: 'Choose environment', rawInput: { prompt: 'Which target?' } },
      options: [
        { optionId: 'opt-staging', name: 'Staging', kind: 'allow_once' as const },
        { optionId: 'opt-prod', name: 'Production', kind: 'allow_once' as const }
      ]
    }
    const question = permissionQuestion(request)
    expect(question).toMatchObject({
      text: 'Which target?',
      allowCustomAnswer: false,
      options: [
        { id: 'opt-staging', label: 'Staging' },
        { id: 'opt-prod', label: 'Production' }
      ]
    })
    expect(question?.optionIdFor('Production')).toBe('opt-prod')
    expect(question?.optionIdFor('opt-prod')).toBe('opt-prod')
    expect(question?.optionIdFor('other')).toBeUndefined()
  })

  it('bounds long warnings, falls back to title, ignores warnings on non-Antigravity, and handles edge cases', () => {
    const longMessage = 'x'.repeat(600)
    const agyMapped = mapAcpPermissionOptions(
      [
        {
          optionId: 'always-long',
          name: 'Always Allow',
          kind: 'allow_always',
          _meta: { 'agy.security.warning': { message: longMessage } }
        },
        {
          optionId: 'always-title',
          name: 'Allow only /tmp/project',
          kind: 'allow_always',
          _meta: { 'agy.security.warning': { title: 'Title warning', message: '   ' } }
        },
        {
          optionId: 'always-blank',
          name: 'Always Allow',
          kind: 'allow_always',
          _meta: { 'agy.security.warning': { title: '  ' } }
        }
      ],
      describePermissionOption
    )
    expect(agyMapped[0].warning).toHaveLength(512)
    expect(agyMapped[0].warning?.endsWith('...')).toBe(true)
    expect(agyMapped[1]).toMatchObject({ optionId: 'always-title', warning: 'Title warning' })
    expect(agyMapped[2].warning).toBeUndefined()

    const nonAgy = mapAcpPermissionOptions([
      {
        optionId: 'custom',
        name: 'Allow only /tmp/project',
        kind: 'allow_always',
        _meta: { 'agy.security.warning': { message: 'Ignored outside Antigravity' } }
      },
      { optionId: 'deny-only', name: 'Deny', kind: 'reject_once' }
    ])
    expect(nonAgy[0]).toEqual({
      optionId: 'custom',
      decision: 'acceptAlways',
      label: undefined,
      name: 'Allow only /tmp/project'
    })
  })

  it('ignores ordinary tool calls, rejects ambiguous/invalid options, and bounds long question text', () => {
    const question = permissionQuestion({
      sessionId: 'session',
      toolCall: { toolCallId: 'interaction_2', title: 'Fallback prompt' },
      options: [
        { optionId: 'a', name: 'Same', kind: 'allow_once' },
        { optionId: 'b', name: 'Same', kind: 'allow_once' }
      ]
    })
    expect(
      permissionQuestion({ sessionId: 'session', toolCall: { toolCallId: 'call_1' }, options: [] })
    ).toBeUndefined()
    expect(
      permissionQuestion({ sessionId: 'session', toolCall: { toolCallId: 'interaction_empty' }, options: [] })
    ).toBeUndefined()
    expect(
      permissionQuestion({
        sessionId: 'session',
        toolCall: { toolCallId: 'interaction_blank_id' },
        options: [{ optionId: '   ', name: 'Ok', kind: 'allow_once' }]
      })
    ).toBeUndefined()
    expect(
      permissionQuestion({
        sessionId: 'session',
        toolCall: { toolCallId: 'interaction_dup_id' },
        options: [
          { optionId: 'dup', name: 'One', kind: 'allow_once' },
          { optionId: 'dup', name: 'Two', kind: 'allow_once' }
        ]
      })
    ).toBeUndefined()

    expect(question?.text).toBe('Fallback prompt')
    expect(question?.allowCustomAnswer).toBe(false)
    expect(question?.options).toEqual([
      { id: 'a', label: 'Same' },
      { id: 'b', label: 'Same' }
    ])
    expect(question?.optionIdFor('Same')).toBeUndefined()
    expect(question?.optionIdFor('a')).toBe('a')
    expect(question?.optionIdFor('b')).toBe('b')

    const bounded = permissionQuestion({
      sessionId: 'session',
      toolCall: { toolCallId: 'interaction_long', rawInput: { prompt: 'q'.repeat(8_100) } },
      options: [{ optionId: 'long-opt', name: 'l'.repeat(600), kind: 'allow_once' }]
    })
    expect(bounded?.text).toHaveLength(8_000)
    expect(bounded?.text.endsWith('...')).toBe(true)
    expect(bounded?.options[0].label).toHaveLength(512)
    expect(bounded?.options[0].label.endsWith('...')).toBe(true)
  })

  it('bounds long question text and option labels without cutting a surrogate pair', () => {
    const split = permissionQuestion({
      sessionId: 'session',
      toolCall: {
        toolCallId: 'interaction_emoji_split',
        rawInput: { prompt: `${'q'.repeat(7_996)}😀tail` }
      },
      options: [{ optionId: 'emoji-opt-split', name: `${'l'.repeat(508)}😀tail`, kind: 'allow_once' }]
    })
    expect(split?.text).toBe(`${'q'.repeat(7_996)}...`)
    expect(split?.options[0].label).toBe(`${'l'.repeat(508)}...`)

    const intact = permissionQuestion({
      sessionId: 'session',
      toolCall: {
        toolCallId: 'interaction_emoji_intact',
        rawInput: { prompt: `${'q'.repeat(7_995)}😀tail` }
      },
      options: [{ optionId: 'emoji-opt-intact', name: `${'l'.repeat(507)}😀tail`, kind: 'allow_once' }]
    })
    expect(intact?.text).toBe(`${'q'.repeat(7_995)}😀...`)
    expect(intact?.options[0].label).toBe(`${'l'.repeat(507)}😀...`)
  })

  it('assigns structured i18n labels for Yes allow once, Reject once, Cancel, and Never allow ACP options', () => {
    const mapped = mapAcpPermissionOptions([
      { optionId: 'yes-once', name: 'Yes, allow once', kind: 'allow_once' },
      { optionId: 'rej-once', name: 'Reject once', kind: 'reject_once' },
      { optionId: 'rej-cancel', name: 'Cancel', kind: 'reject_once' },
      { optionId: 'rej-always', name: 'No, never allow', kind: 'reject_always' }
    ])

    expect(mapped.map((option) => ({ optionId: option.optionId, label: option.label }))).toEqual([
      { optionId: 'yes-once', label: 'allow_once' },
      { optionId: 'rej-once', label: 'deny' },
      { optionId: 'rej-cancel', label: 'cancel' },
      { optionId: 'rej-always', label: 'deny_always' }
    ])
  })

  it('streams parallel invoke_subagent transcripts into ACP v1.35 subagent updates and cleans up on close', async () => {
    const brainDir = await mkdtemp(path.join(os.tmpdir(), 'agy-subagent-test-'))
    const rootId = '11111111-1111-4111-8111-111111111111'
    const childOne = '22222222-2222-4222-8222-222222222222'
    const childTwo = '33333333-3333-4333-8333-333333333333'
    const logPath = (id: string) => path.join(brainDir, id, '.system_generated', 'logs', 'transcript.jsonl')

    try {
      await mkdir(path.dirname(logPath(rootId)), { recursive: true })
      await mkdir(path.dirname(logPath(childOne)), { recursive: true })
      await mkdir(path.dirname(logPath(childTwo)), { recursive: true })

      const notifications: AcpSessionNotification[] = []
      const adapter = createAntigravityAdapter({
        watchTranscript: createAntigravityTranscriptWatcher(brainDir, 15)
      })
      const session = adapter.bind!({
        agent: { request: vi.fn() },
        agentCapabilities: undefined,
        sessionId: rootId,
        currentModel: () => undefined,
        emitUpdate: (note) => notifications.push(note)
      })

      const invokeOneInput = { Prompt: 'Inspect main architecture', Role: 'Main Researcher', TypeName: 'research' }
      const invokeTwoInput = { Prompt: 'Inspect renderer UI', Role: 'UI Researcher', TypeName: 'research' }
      session.observeUpdate!({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-invoke-1',
        title: 'Run invoke_subagent',
        name: 'invoke_subagent',
        rawInput: invokeOneInput
      })
      session.observeUpdate!({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-invoke-2',
        title: 'Run invoke_subagent',
        name: 'invoke_subagent',
        rawInput: invokeTwoInput
      })

      await writeFile(
        logPath(rootId),
        [
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            tool_calls: [
              { name: 'invoke_subagent', args: { Prompt: '"Inspect main architecture"', Role: '"Main Researcher"' } },
              { name: 'invoke_subagent', args: { Prompt: '"Inspect renderer UI"', Role: '"UI Researcher"' } }
            ]
          }),
          JSON.stringify({
            type: 'GENERIC',
            content: `Created the following subagent:\n{"conversationId":"${childOne}"}`
          }),
          JSON.stringify({
            type: 'GENERIC',
            content: `Created the following subagent:\n{"conversationId":"${childTwo}"}`
          })
        ].join('\n') + '\n'
      )

      await writeFile(
        logPath(childOne),
        [
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            thinking: 'Reading architecture doc',
            input_tokens: 1200,
            output_tokens: 80,
            tool_calls: [{ name: 'read_file', args: { Path: '"/repo/README.md"' } }]
          }),
          JSON.stringify({ type: 'GENERIC', content: 'README lines 1-20' }),
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            tool_calls: [{ name: 'send_message', args: { Recipient: `"${rootId}"`, Message: '"Main findings"' } }]
          }),
          JSON.stringify({ type: 'GENERIC', content: 'Message delivered' }),
          JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: 'All done.' })
        ].join('\n') + '\n'
      )

      await writeFile(
        logPath(childTwo),
        [
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            tool_calls: [
              { name: 'run_command', args: { CommandLine: '"ls src/renderer"', toolSummary: '"List renderer"' } }
            ]
          }),
          JSON.stringify({ type: 'GENERIC', content: 'pages/\ncomponents/' })
        ].join('\n') + '\n'
      )

      await vi.waitFor(() => {
        expect(
          notifications.some(
            (n) =>
              n.sessionId === rootId &&
              n.update.sessionUpdate === 'subagent_update' &&
              n.update.sessionId === childOne &&
              n.update.state?.state === 'idle'
          )
        ).toBe(true)
        expect(
          notifications.some(
            (n) =>
              n.sessionId === childTwo &&
              n.update.sessionUpdate === 'tool_call_update' &&
              n.update.status === 'completed'
          )
        ).toBe(true)
      })

      expect(notifications).toContainEqual({
        sessionId: rootId,
        update: expect.objectContaining({
          sessionUpdate: 'subagent_update',
          sessionId: childOne,
          title: 'Main Researcher',
          state: { state: 'running' }
        })
      })
      expect(notifications).toContainEqual({
        sessionId: rootId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-invoke-1',
          content: [{ type: 'session', sessionId: childOne }]
        }
      })
      expect(notifications).toContainEqual({
        sessionId: rootId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-invoke-2',
          content: [{ type: 'session', sessionId: childTwo }]
        }
      })
      expect(notifications).toContainEqual({
        sessionId: rootId,
        update: expect.objectContaining({
          sessionUpdate: 'session_message',
          senderSessionId: childOne,
          recipientSessionId: rootId,
          content: [{ type: 'text', text: 'Main findings' }]
        })
      })
      expect(notifications).toContainEqual({
        sessionId: childOne,
        update: expect.objectContaining({
          sessionUpdate: 'tool_call',
          name: 'read_file',
          kind: 'read',
          locations: [{ path: '/repo/README.md' }]
        })
      })
      expect(notifications).toContainEqual({
        sessionId: childOne,
        update: { sessionUpdate: 'usage_update', used: 1280, size: 0 }
      })

      await appendFile(
        logPath(rootId),
        JSON.stringify({
          type: 'SYSTEM_MESSAGE',
          content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-07T04:00:00Z sender=${childTwo} priority=HIGH content=UI summary\n</SYSTEM_MESSAGE>`
        }) + '\n'
      )

      await vi.waitFor(() => {
        expect(
          notifications.some(
            (n) =>
              n.sessionId === rootId &&
              n.update.sessionUpdate === 'subagent_update' &&
              n.update.sessionId === childTwo &&
              n.update.state?.state === 'idle'
          )
        ).toBe(true)
      })

      session.close!()
    } finally {
      await rm(brainDir, { recursive: true, force: true })
    }
  })

  it('disables synthetic transcript watching if Antigravity emits native subagent_update and rejects non-UUID paths', () => {
    const watchMock = vi.fn(() => vi.fn())
    const adapter = createAntigravityAdapter({ watchTranscript: watchMock })
    const notifications: AcpSessionNotification[] = []

    const nonUuidSession = adapter.bind!({
      agent: { request: vi.fn() },
      agentCapabilities: undefined,
      sessionId: '../escape',
      currentModel: () => undefined,
      emitUpdate: (note) => notifications.push(note)
    })
    nonUuidSession.observeUpdate!({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-bad',
      title: 'Run invoke_subagent',
      name: 'invoke_subagent',
      rawInput: { Prompt: 'x' }
    })
    expect(watchMock).not.toHaveBeenCalled()

    const stopParent = vi.fn()
    watchMock.mockReturnValueOnce(stopParent)
    const uuidSession = adapter.bind!({
      agent: { request: vi.fn() },
      agentCapabilities: undefined,
      sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      currentModel: () => undefined,
      emitUpdate: (note) => notifications.push(note)
    })
    uuidSession.observeUpdate!({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-native',
      title: 'Run invoke_subagent',
      name: 'invoke_subagent',
      rawInput: { Prompt: 'Check native' }
    })
    expect(watchMock).toHaveBeenCalledTimes(1)

    uuidSession.observeUpdate!({
      sessionUpdate: 'subagent_update',
      sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      title: 'Native Subagent',
      state: { state: 'running' }
    })
    expect(stopParent).toHaveBeenCalledTimes(1)
  })

  it('keeps child session invoke_subagent updates out of the Antigravity root observer', () => {
    const rootId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const childId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const watchMock = vi.fn(() => vi.fn())
    const adapter = createAntigravityAdapter({ watchTranscript: watchMock })
    const session = adapter.bind!({
      agent: { request: vi.fn() },
      agentCapabilities: undefined,
      sessionId: rootId,
      currentModel: () => undefined,
      emitUpdate: () => {}
    })
    // Antigravity harness only observes root updates (does not opt into observeChildUpdate).
    expect(session.observeChildUpdate).toBeUndefined()

    const bridge = new AntigravitySubagentBridge(rootId, () => {}, watchMock)
    bridge.observeUpdate(
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'child-invoke-call',
        title: 'Run invoke_subagent',
        name: 'invoke_subagent',
        rawInput: { Prompt: 'Nested child call' }
      },
      childId
    )
    expect(watchMock).not.toHaveBeenCalled()

    bridge.observeUpdate(
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'root-invoke-call',
        title: 'Run invoke_subagent',
        name: 'invoke_subagent',
        rawInput: { Prompt: 'Root call' }
      },
      rootId
    )
    expect(watchMock).toHaveBeenCalledTimes(1)
    bridge.close()
  })

  it('truncates synthetic subagent descriptions without cutting a surrogate pair', () => {
    const rootId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const splitChildId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const intactChildId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const notifications: AcpSessionNotification[] = []
    let parentLines: ((lines: readonly string[]) => void) | undefined
    const watchTranscript = (sessionId: string, onLines: (lines: readonly string[]) => void) => {
      if (sessionId === rootId) parentLines = onLines
      return () => {}
    }
    const bridge = new AntigravitySubagentBridge(
      rootId,
      (notification) => notifications.push(notification),
      watchTranscript
    )

    const splitPrompt = `${'a'.repeat(158)}😀tail`
    const intactPrompt = `${'a'.repeat(157)}😀tail`
    bridge.observeUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-split',
      title: 'Run invoke_subagent',
      name: 'invoke_subagent',
      rawInput: { Prompt: splitPrompt, Role: 'Split' }
    })
    bridge.observeUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-intact',
      title: 'Run invoke_subagent',
      name: 'invoke_subagent',
      rawInput: { Prompt: intactPrompt, Role: 'Intact' }
    })
    parentLines?.([
      JSON.stringify({
        type: 'GENERIC',
        content: `Created the following subagent:\n${JSON.stringify({ conversationId: splitChildId })}`
      }),
      JSON.stringify({
        type: 'GENERIC',
        content: `Created the following subagent:\n${JSON.stringify({ conversationId: intactChildId })}`
      })
    ])

    expect(notifications).toContainEqual({
      sessionId: rootId,
      update: expect.objectContaining({
        sessionUpdate: 'subagent_update',
        sessionId: splitChildId,
        description: `${'a'.repeat(158)}…`
      })
    })
    expect(notifications).toContainEqual({
      sessionId: rootId,
      update: expect.objectContaining({
        sessionUpdate: 'subagent_update',
        sessionId: intactChildId,
        description: `${'a'.repeat(157)}😀…`
      })
    })
    bridge.close()
  })

  it('closes synthetic post-settle continuation immediately when fresh transcript SYSTEM_MESSAGE + DONE arrives', async () => {
    const rootId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const emit = (frame: object) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
    const notify = (update: object) => emit({ method: 'session/update', params: { sessionId: rootId, update } })
    const prompts: Array<number | string> = []
    stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().trim().split('\n')) {
        if (!line) continue
        const msg = JSON.parse(line) as { id?: number | string; method?: string }
        if (msg.method === 'initialize' && msg.id != null) {
          emit({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })
        } else if (msg.method === 'session/new' && msg.id != null) {
          emit({ id: msg.id, result: { sessionId: rootId } })
        } else if (msg.method === 'session/prompt' && msg.id != null) {
          prompts.push(msg.id)
        }
      }
    })

    let pushTranscriptLines: ((lines: readonly string[]) => void) | undefined
    const watchMock = vi.fn((_sessionId: string, onLines: (lines: readonly string[]) => void) => {
      pushTranscriptLines = onLines
      // Historical replay lines before wake must not break later continuations.
      onLines([JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [] })])
      return vi.fn()
    })

    const nativeTurns: Array<{ state: string }> = []
    const chunks: string[] = []
    const client = connectAcpStdio(stdin, stdout, {
      clientInfo: { name: 'fixture', version: '0.0.0' },
      backendId: runtimeId<'backend'>('antigravity-acp'),
      closeAndJoin: async () => {
        stdin.destroy()
        stdout.destroy()
      },
      report: (error) => {
        throw error
      },
      callbacks: {},
      events: {
        opened() {},
        nativeTurn(event) {
          nativeTurns.push({ state: event.state })
          return true
        },
        content(_kind, part) {
          if (part.type === 'text') chunks.push(part.text)
        },
        tool() {},
        plan() {},
        title() {},
        notice() {},
        usage() {},
        commands() {},
        options() {},
        compaction() {}
      },
      harness: createAntigravityAdapter({ watchTranscript: watchMock })
    })

    try {
      const session = await (await client.initialize()).create({ cwd: '/fixture', mcpServers: [] }, async () => {})
      const p1 = session.acp.runPrompt({
        inputId: runtimeId<'input'>('t1'),
        content: [{ type: 'text', text: 'run daemon' }]
      })
      await vi.waitFor(() => expect(prompts).toHaveLength(1))
      notify({
        sessionUpdate: 'tool_call',
        toolCallId: 'cmd-1',
        kind: 'execute',
        name: 'run_command',
        title: 'sleep 10',
        status: 'in_progress'
      })
      notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'DAEMON_STARTED' } })
      emit({ id: prompts[0], result: { stopReason: 'end_turn' } })
      await p1
      expect(watchMock).toHaveBeenCalledTimes(1)
      expect(nativeTurns).toEqual([])

      notify({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'cmd-1',
        status: 'completed',
        rawOutput: { output: 'DONE' }
      })
      notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Finished!' } })
      await vi.waitFor(() => expect(nativeTurns).toEqual([{ state: 'started' }]))

      pushTranscriptLines?.([
        JSON.stringify({ type: 'SYSTEM_MESSAGE', content: 'Task finished' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Finished!' })
      ])
      expect(nativeTurns).toEqual([{ state: 'started' }, { state: 'finished' }])
      expect(chunks).toEqual(['DAEMON_STARTED', 'Finished!'])
    } finally {
      await client.shutdown()
    }
  })

  it('tracks Antigravity mid-turn background command tasks from transcript GENERIC and clears them on SYSTEM_MESSAGE', async () => {
    const rootId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const emit = (frame: object) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
    const notify = (update: object) => emit({ method: 'session/update', params: { sessionId: rootId, update } })
    const prompts: Array<number | string> = []
    stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().trim().split('\n')) {
        if (!line) continue
        const msg = JSON.parse(line) as { id?: number | string; method?: string }
        if (msg.method === 'initialize' && msg.id != null) {
          emit({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })
        } else if (msg.method === 'session/new' && msg.id != null) {
          emit({ id: msg.id, result: { sessionId: rootId } })
        } else if (msg.method === 'session/prompt' && msg.id != null) {
          prompts.push(msg.id)
        }
      }
    })

    let pushTranscriptLines: ((lines: readonly string[]) => void) | undefined
    const watchMock = vi.fn((_sessionId: string, onLines: (lines: readonly string[]) => void) => {
      pushTranscriptLines = onLines
      // Completed historical pair in initial batch must cancel out without emitting an active task.
      onLines([
        JSON.stringify({
          type: 'GENERIC',
          content: 'Tool is running as a background task with task id: old/task-1\nTask Description: old cmd'
        }),
        JSON.stringify({
          type: 'SYSTEM_MESSAGE',
          content: 'Task id "old/task-1" finished with result:\nCommand exited with code 0.'
        })
      ])
      return vi.fn()
    })

    const seenTools = new Set<string>()
    const taskSnapshots: Array<
      ReadonlyArray<{ id: string; type: string; description: string; toolCallId?: string; outputFile?: string }>
    > = []
    const client = connectAcpStdio(stdin, stdout, {
      clientInfo: { name: 'fixture', version: '0.0.0' },
      backendId: runtimeId<'backend'>('antigravity-acp'),
      closeAndJoin: async () => {
        stdin.destroy()
        stdout.destroy()
      },
      report: (error) => {
        throw error
      },
      callbacks: {},
      events: {
        opened() {},
        backgroundTasks(tasks) {
          taskSnapshots.push(tasks)
        },
        content() {},
        tool(id) {
          seenTools.add(id)
        },
        plan() {},
        title() {},
        notice() {},
        usage() {},
        commands() {},
        options() {},
        compaction() {}
      },
      harness: createAntigravityAdapter({ watchTranscript: watchMock })
    })

    try {
      const session = await (await client.initialize()).create({ cwd: '/fixture', mcpServers: [] }, async () => {})
      const p1 = session.acp.runPrompt({
        inputId: runtimeId<'input'>('t1'),
        content: [{ type: 'text', text: 'git fetch origin main' }]
      })
      await vi.waitFor(() => expect(prompts).toHaveLength(1))
      notify({
        sessionUpdate: 'tool_call',
        toolCallId: 'cmd-fetch-1',
        kind: 'execute',
        name: 'run_command',
        title: 'git fetch origin main',
        rawInput: { CommandLine: 'git fetch origin main', WaitMsBeforeAsync: 5000 },
        status: 'in_progress'
      })
      await vi.waitFor(() => expect(watchMock).toHaveBeenCalledTimes(1))
      expect(taskSnapshots).toEqual([])

      pushTranscriptLines?.([
        JSON.stringify({
          type: 'GENERIC',
          status: 'RUNNING',
          content:
            'Tool is running as a background task with task id: aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/task-2\nTask Description: git fetch origin main\nTask logs are available at: file:///tmp/agy/task-2.log'
        })
      ])
      expect(taskSnapshots.at(-1)).toEqual([
        {
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/task-2',
          type: 'local_bash',
          description: 'git fetch origin main',
          toolCallId: 'cmd-fetch-1',
          outputFile: '/tmp/agy/task-2.log'
        }
      ])

      pushTranscriptLines?.([
        JSON.stringify({
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content:
            'sender=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/task-2 Task id "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/task-2" finished with result:\nCommand exited with code 0.'
        })
      ])
      expect(taskSnapshots.at(-1)).toEqual([])

      // Also verify manage_task(status) keeps a running task while manage_task(kill) clears it.
      notify({
        sessionUpdate: 'tool_call',
        toolCallId: 'cmd-daemon-2',
        kind: 'execute',
        name: 'run_command',
        title: 'pnpm dev',
        rawInput: { CommandLine: 'pnpm dev', IsDaemon: true },
        status: 'in_progress'
      })
      await vi.waitFor(() => expect(seenTools.has('cmd-daemon-2')).toBe(true))
      pushTranscriptLines?.([
        JSON.stringify({
          type: 'GENERIC',
          status: 'RUNNING',
          content:
            'Tool is running as a background task with task id: aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/task-3\nTask Description: pnpm dev'
        })
      ])
      expect(taskSnapshots.at(-1)).toEqual([
        {
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/task-3',
          type: 'local_bash',
          description: 'pnpm dev',
          toolCallId: 'cmd-daemon-2'
        }
      ])

      notify({
        sessionUpdate: 'tool_call',
        toolCallId: 'mt-status',
        name: 'manage_task',
        title: 'Run manage_task',
        rawInput: { Action: 'status', TaskId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/task-3' },
        status: 'in_progress'
      })
      notify({ sessionUpdate: 'tool_call_update', toolCallId: 'mt-status', status: 'completed' })
      await vi.waitFor(() => expect(seenTools.has('mt-status')).toBe(true))
      expect(taskSnapshots.at(-1)).toEqual([
        {
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/task-3',
          type: 'local_bash',
          description: 'pnpm dev',
          toolCallId: 'cmd-daemon-2'
        }
      ])

      notify({
        sessionUpdate: 'tool_call',
        toolCallId: 'mt-kill',
        name: 'manage_task',
        title: 'Run manage_task',
        rawInput: { Action: 'kill', TaskId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/task-3' },
        status: 'in_progress'
      })
      notify({ sessionUpdate: 'tool_call_update', toolCallId: 'mt-kill', status: 'completed' })
      await vi.waitFor(() => expect(taskSnapshots.at(-1)).toEqual([]))

      // Canceled tasks, server-restart notices, empty manage_task(list) output, and DONE tool output quoting the banner.
      pushTranscriptLines?.([
        JSON.stringify({
          type: 'GENERIC',
          status: 'RUNNING',
          content:
            'Created At: 2026-12-24T16:37:16+08:00\nTool is running as a background task with task id: aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/task-4\nTask Description: git log -S pendingSteerIds'
        })
      ])
      expect(taskSnapshots.at(-1)).toEqual([
        {
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/task-4',
          type: 'local_bash',
          description: 'git log -S pendingSteerIds'
        }
      ])

      pushTranscriptLines?.([
        JSON.stringify({
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content:
            '[Message] timestamp=2026-12-24T08:37:34Z sender=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/task-4 priority=MESSAGE_PRIORITY_LOW content=Task id "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/task-4" was canceled with result:\nTool execution was canceled'
        })
      ])
      expect(taskSnapshots.at(-1)).toEqual([])

      // Server restart clears all remaining background tasks.
      pushTranscriptLines?.([
        JSON.stringify({
          type: 'GENERIC',
          status: 'RUNNING',
          content:
            'Created At: 2026-12-24T16:40:00+08:00\nTool is running as a background task with task id: aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/task-5\nTask Description: pnpm dev'
        })
      ])
      expect(taskSnapshots.at(-1)).toHaveLength(1)
      pushTranscriptLines?.([
        JSON.stringify({
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content:
            '[Message] timestamp=2026-12-24T08:49:23Z sender=system priority=MESSAGE_PRIORITY_LOW content=[Notice] All your subagents and background tasks have been stopped due to server restart.'
        })
      ])
      expect(taskSnapshots.at(-1)).toEqual([])

      // Completed tool output (e.g. read_file / rg) mentioning the literal background-task banner must not register a ghost task.
      pushTranscriptLines?.([
        JSON.stringify({
          type: 'GENERIC',
          status: 'DONE',
          content:
            'Created At: 2026-12-24T17:17:39+08:00\nCompleted At: 2026-12-24T17:17:39+08:00\nShowing lines 105-310 of 441\nconst idMatch = /Tool is running as a background task with task id:\\s*([^\\s\\r\\n]+)/.exec(content)'
        })
      ])
      expect(taskSnapshots.at(-1)).toEqual([])

      // manage_task(list) reporting no running tasks clears any stale entries.
      pushTranscriptLines?.([
        JSON.stringify({
          type: 'GENERIC',
          status: 'RUNNING',
          content:
            'Created At: 2026-12-24T17:00:00+08:00\nTool is running as a background task with task id: aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/task-6\nTask Description: stale task'
        })
      ])
      expect(taskSnapshots.at(-1)).toHaveLength(1)
      pushTranscriptLines?.([
        JSON.stringify({
          type: 'GENERIC',
          status: 'DONE',
          content:
            'Created At: 2026-12-24T17:15:23+08:00\nCompleted At: 2026-12-24T17:15:25+08:00\nNo background tasks are currently running.'
        })
      ])
      expect(taskSnapshots.at(-1)).toEqual([])

      emit({ id: prompts[0], result: { stopReason: 'end_turn' } })
      await p1
    } finally {
      await client.shutdown()
    }
  })

  it('routes Antigravity built-in task commands as user messages while keeping controls and Skills distinct', () => {
    const session = antigravityPreset.protocol.bind!({
      agent: { request: vi.fn() },
      agentCapabilities: undefined,
      sessionId: 'session',
      currentModel: () => undefined
    })

    for (const name of [
      'agy-customizations',
      'antigravity-guide',
      'boost',
      'browser',
      'btw',
      'goal',
      'grill-me',
      'learn',
      'plugin',
      'run-workflow',
      'schedule',
      'swarm',
      'teamwork'
    ]) {
      expect(session.describeCommand!({ name, description: name })).toEqual({ submitAsMessage: true })
    }
    expect(session.describeCommand!({ name: 'compact', description: 'Compact' })).toEqual({ argsAsMessage: true })
    expect(session.describeCommand!({ name: 'plan', description: 'Plan' })).toBeUndefined()
    expect(session.describeCommand!({ name: 'clear', description: 'Clear' })).toBeUndefined()
    expect(session.describeCommand!({ name: 'poteto-mode', description: 'Skill' })).toEqual({ skill: true })
  })

  it('preserves quota groups and periods via agy usage --json and omits the zero-date sentinel', async () => {
    const resetTime = '2026-12-19T21:51:57Z'
    const calls: string[][] = []
    const spawn: SpawnStdio = ({ args }) => {
      calls.push([...args])
      const payload = JSON.stringify({
        status: 'SUCCESS',
        num_turns: 0,
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Gemini Models',
                buckets: [
                  {
                    id: 'gemini-5h',
                    name: 'Five Hour Limit Remaining',
                    window: '5h',
                    remaining_fraction: 0.75,
                    reset_time: resetTime
                  },
                  {
                    id: 'gemini-weekly',
                    name: 'Weekly Limit Remaining',
                    window: 'weekly',
                    remaining_fraction: 1,
                    reset_time: '1970-01-01T00:00:00Z'
                  }
                ]
              },
              {
                name: 'Claude and GPT models',
                buckets: [
                  {
                    id: '3p-weekly',
                    name: 'Weekly Limit Remaining',
                    window: 'weekly',
                    remaining_fraction: 1
                  }
                ]
              }
            ]
          }
        }
      })
      const stdout = Readable.from([Buffer.from(payload)])
      const closed: StdioProcess['closed'] = new Promise((resolve) => {
        stdout.once('end', () => resolve({ kind: 'exited', code: 0, signal: null }))
      })
      return { stdout, stdin: new PassThrough(), stderr: new PassThrough().end(), closed, closeAndJoin: async () => {} }
    }

    const quota = await readAntigravitySubscriptionUsage(
      { executable: 'agy', args: [], env: {}, cwd: '/test' },
      spawn,
      new AbortController().signal
    )
    expect(calls).toEqual([['usage', '--json']])
    expect(quota).toMatchObject({
      status: 'available',
      windows: [
        {
          id: '0:gemini-5h',
          groupLabel: 'Gemini Models',
          label: 'Five Hour Limit',
          durationMinutes: 300,
          usedRatio: 0.25,
          resetsAt: Date.parse(resetTime)
        },
        {
          id: '0:gemini-weekly',
          groupLabel: 'Gemini Models',
          label: 'Weekly Limit',
          durationMinutes: 10080,
          usedRatio: 0,
          resetsAt: undefined
        },
        {
          id: '1:3p-weekly',
          groupLabel: 'Claude and GPT models',
          label: 'Weekly Limit',
          durationMinutes: 10080,
          usedRatio: 0,
          resetsAt: undefined
        }
      ]
    })
  })

  it('handles Antigravity API-key env guards, signed-out errors, legacy CLIs, missing fractions, and empty groups', async () => {
    const noSpawn: SpawnStdio = vi.fn()
    const guardedEnvs: ReadonlyArray<Record<string, string>> = [
      { GEMINI_API_KEY: 'key' },
      { GOOGLE_API_KEY: 'key' },
      { GOOGLE_APPLICATION_CREDENTIALS: '/tmp/sa.json' },
      { GOOGLE_CLOUD_PROJECT: 'proj' },
      { GEMINI_HOME: '/tmp/gemini' }
    ]
    for (const env of guardedEnvs) {
      await expect(
        readAntigravitySubscriptionUsage(
          { executable: 'agy', args: [], env, cwd: '/test' },
          noSpawn,
          new AbortController().signal
        )
      ).resolves.toEqual({ status: 'unsupported' })
    }
    expect(noSpawn).not.toHaveBeenCalled()

    const mockRun = (code: number, stdoutText: string, stderrText = ''): SpawnStdio => {
      return () => {
        const stdout = Readable.from(stdoutText ? [Buffer.from(stdoutText)] : [])
        const stderr = Readable.from(stderrText ? [Buffer.from(stderrText)] : [])
        const closed: StdioProcess['closed'] = Promise.all([
          new Promise<void>((resolve) => stdout.once('end', resolve)),
          new Promise<void>((resolve) => stderr.once('end', resolve))
        ]).then(() => ({ kind: 'exited', code, signal: null }))
        return { stdout, stderr, stdin: new PassThrough(), closed, closeAndJoin: async () => {} }
      }
    }

    await expect(
      readAntigravitySubscriptionUsage(
        { executable: 'agy', args: [], env: {}, cwd: '/test' },
        mockRun(1, 'Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\n'),
        new AbortController().signal
      )
    ).resolves.toEqual({ status: 'signed-out' })

    await expect(
      readAntigravitySubscriptionUsage(
        { executable: 'agy', args: [], env: {}, cwd: '/test' },
        mockRun(2, '', 'Error: unexpected argument "usage".\n'),
        new AbortController().signal
      )
    ).resolves.toEqual({ status: 'unsupported' })

    await expect(
      readAntigravitySubscriptionUsage(
        { executable: 'agy', args: [], env: {}, cwd: '/test' },
        mockRun(2, '', 'flags provided but not defined: -json\n'),
        new AbortController().signal
      )
    ).resolves.toEqual({ status: 'unsupported' })

    await expect(
      readAntigravitySubscriptionUsage(
        { executable: 'agy', args: [], env: {}, cwd: '/test' },
        mockRun(
          0,
          JSON.stringify({
            status: 'SUCCESS',
            command: {
              name: 'usage',
              data: {
                groups: [
                  {
                    name: 'Gemini Models',
                    buckets: [
                      { id: 'missing', name: 'Quota Remaining', window: '5h' },
                      { id: 'ok', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.4 }
                    ]
                  }
                ]
              }
            }
          })
        ),
        new AbortController().signal
      )
    ).resolves.toMatchObject({
      status: 'available',
      windows: [{ id: '0:ok', label: 'Weekly Limit', durationMinutes: 10080 }]
    })

    await expect(
      readAntigravitySubscriptionUsage(
        { executable: 'agy', args: [], env: {}, cwd: '/test' },
        mockRun(
          0,
          JSON.stringify({
            status: 'SUCCESS',
            command: {
              name: 'usage',
              data: {
                groups: [{ name: 'Gemini Models', buckets: [{ id: 'missing', name: 'Quota Remaining' }] }]
              }
            }
          })
        ),
        new AbortController().signal
      )
    ).resolves.toEqual({ status: 'unavailable' })

    await expect(
      readAntigravitySubscriptionUsage(
        { executable: 'agy', args: [], env: {}, cwd: '/test' },
        mockRun(
          0,
          JSON.stringify({
            status: 'SUCCESS',
            command: {
              name: 'usage',
              data: { groups: [{ name: 'Shared Workspace Pool' }] }
            }
          })
        ),
        new AbortController().signal
      )
    ).resolves.toEqual({ status: 'unsupported' })

    await expect(
      readAntigravitySubscriptionUsage(
        { executable: 'agy', args: [], env: {}, cwd: '/test' },
        mockRun(0, '{not valid json'),
        new AbortController().signal
      )
    ).resolves.toEqual({ status: 'unavailable' })
  })

  it('streams swarm workers across add, idle wait, follow-up wakeup, board messages, and kill', async () => {
    const brainDir = await mkdtemp(path.join(os.tmpdir(), 'agy-swarm-test-'))
    const rootId = '11111111-1111-4111-8111-111111111111'
    const workerOne = '22222222-2222-4222-8222-222222222222'
    const workerTwo = '33333333-3333-4333-8333-333333333333'
    const historicalKilled = '44444444-4444-4444-8444-444444444444'
    const logPath = (id: string) => path.join(brainDir, id, '.system_generated', 'logs', 'transcript.jsonl')
    const swarmDir = path.join(brainDir, rootId, '.system_generated', 'swarm')
    const membersPath = path.join(swarmDir, 'members.json')
    const boardPath = path.join(swarmDir, 'board.jsonl')

    try {
      await mkdir(path.dirname(logPath(rootId)), { recursive: true })
      await mkdir(path.dirname(logPath(workerOne)), { recursive: true })
      await mkdir(path.dirname(logPath(workerTwo)), { recursive: true })
      await mkdir(path.dirname(logPath(historicalKilled)), { recursive: true })
      await mkdir(swarmDir, { recursive: true })

      await writeFile(
        logPath(historicalKilled),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'read_file', args: { Path: '"/repo/historical.ts"' } }]
        }) + '\n'
      )

      const notifications: AcpSessionNotification[] = []
      const adapter = createAntigravityAdapter({
        watchTranscript: createAntigravityTranscriptWatcher(brainDir, 15),
        watchSwarm: createAntigravitySwarmWatcher(brainDir, 15)
      })
      const session = adapter.bind!({
        agent: { request: vi.fn() },
        agentCapabilities: undefined,
        sessionId: rootId,
        currentModel: () => undefined,
        emitUpdate: (note) => notifications.push(note)
      })

      session.observeUpdate!({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-swarm-1',
        title: 'swarm',
        name: 'swarm',
        rawInput: { action: 'add', name: 'impl-controls', brief: 'Implement controls', workspace: 'share' }
      })
      session.observeUpdate!({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-swarm-2',
        title: 'swarm',
        name: 'swarm',
        rawInput: { action: 'add', name: 'impl-tasks', brief: 'Implement tasks', workspace: 'share' }
      })

      await writeFile(
        membersPath,
        JSON.stringify({
          title: 'P0 Implementation',
          members: {
            coordinator: {
              conversation_id: rootId,
              role: 'coordinator',
              phase: 'RUNNING',
              wake_mode: 'mentions',
              killed: false
            },
            old_worker: {
              conversation_id: historicalKilled,
              role: 'worker',
              phase: 'KILLED',
              wake_mode: 'working',
              killed: true
            },
            'impl-controls': {
              conversation_id: workerOne,
              role: 'worker',
              phase: 'RUNNING',
              wake_mode: 'working',
              killed: false,
              model: 'gemini-4-neon-high',
              workspace: '/worktrees/impl-controls'
            },
            'impl-tasks': {
              conversation_id: workerTwo,
              role: 'worker',
              phase: 'RUNNING',
              wake_mode: 'working',
              killed: false,
              model: 'gemini-4-neon-high',
              workspace: '/worktrees/impl-tasks'
            }
          }
        })
      )

      await writeFile(
        boardPath,
        [
          JSON.stringify({ seq: 1, agent: 'coordinator', text: '@impl-controls Implement controls', kind: 'brief' }),
          JSON.stringify({ seq: 2, agent: 'coordinator', text: '@impl-tasks Implement tasks', kind: 'brief' })
        ].join('\n') + '\n'
      )

      await writeFile(
        logPath(workerOne),
        [
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            thinking: 'Auditing controls',
            input_tokens: 900,
            output_tokens: 100,
            tool_calls: [{ name: 'read_file', args: { Path: '"/repo/controls.ts"' } }]
          }),
          JSON.stringify({ type: 'GENERIC', content: 'export const ok = true' }),
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            tool_calls: [
              { name: 'post_message', args: { text: '"@coordinator [done] Controls ready"' } },
              { name: 'swarm_wait', args: { since: '2', mentions_only: 'true' } }
            ]
          }),
          JSON.stringify({ type: 'GENERIC', content: '{"status":"posted","seq":3}' }),
          JSON.stringify({
            type: 'GENERIC',
            content: 'Waiting for a message that calls on you by name, or on @all posted after #2.'
          })
        ].join('\n') + '\n'
      )

      await appendFile(
        boardPath,
        JSON.stringify({ seq: 3, agent: 'impl-controls', text: '@coordinator [done] Controls ready' }) + '\n'
      )

      await vi.waitFor(() => {
        expect(
          notifications.some(
            (n) =>
              n.sessionId === rootId &&
              n.update.sessionUpdate === 'subagent_update' &&
              n.update.sessionId === workerOne &&
              n.update.state?.state === 'idle' &&
              n.update.state.stopReason === 'end_turn'
          )
        ).toBe(true)
      })

      // Historical already-killed worker must not have its transcript replayed.
      expect(notifications.some((n) => n.sessionId === historicalKilled)).toBe(false)

      // Parent tool calls are linked to their respective swarm worker session IDs.
      expect(notifications).toContainEqual({
        sessionId: rootId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-swarm-1',
          content: [{ type: 'session', sessionId: workerOne }]
        }
      })
      expect(notifications).toContainEqual({
        sessionId: rootId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-swarm-2',
          content: [{ type: 'session', sessionId: workerTwo }]
        }
      })

      // Worker report is emitted once (deduplicated across post_message and board.jsonl).
      const controlReports = notifications.filter(
        (n) =>
          n.sessionId === rootId &&
          n.update.sessionUpdate === 'session_message' &&
          n.update.senderSessionId === workerOne &&
          n.update.recipientSessionId === rootId
      )
      expect(controlReports).toHaveLength(1)

      // Follow-up board wakeup resumes workerOne from idle back to running (watcher stayed alive).
      await appendFile(
        boardPath,
        JSON.stringify({ seq: 4, agent: 'coordinator', text: '@impl-controls Please fix lint' }) + '\n'
      )
      await appendFile(
        logPath(workerOne),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'run_command', args: { CommandLine: '"pnpm lint"' } }]
        }) + '\n'
      )

      await vi.waitFor(() => {
        const states = notifications
          .filter(
            (n) =>
              n.sessionId === rootId &&
              n.update.sessionUpdate === 'subagent_update' &&
              n.update.sessionId === workerOne &&
              n.update.state !== undefined
          )
          .map((n) => (n.update.sessionUpdate === 'subagent_update' ? n.update.state?.state : undefined))
        expect(states).toEqual(['running', 'idle', 'running'])
      })

      // Killing a running worker transitions it to cancelled idle; killing an already-idle worker preserves end_turn.
      await appendFile(
        logPath(workerOne),
        JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Lint fixed' }) + '\n'
      )
      await vi.waitFor(() => {
        const states = notifications
          .filter(
            (n) =>
              n.sessionId === rootId &&
              n.update.sessionUpdate === 'subagent_update' &&
              n.update.sessionId === workerOne &&
              n.update.state !== undefined
          )
          .map((n) => (n.update.sessionUpdate === 'subagent_update' ? n.update.state?.state : undefined))
        expect(states).toEqual(['running', 'idle', 'running', 'idle'])
      })

      await writeFile(
        membersPath,
        JSON.stringify({
          title: 'P0 Implementation',
          members: {
            coordinator: {
              conversation_id: rootId,
              role: 'coordinator',
              phase: 'RUNNING',
              wake_mode: 'mentions',
              killed: false
            },
            'impl-controls': {
              conversation_id: workerOne,
              role: 'worker',
              phase: 'KILLED',
              wake_mode: 'mentions',
              killed: true
            },
            'impl-tasks': {
              conversation_id: workerTwo,
              role: 'worker',
              phase: 'KILLED',
              wake_mode: 'working',
              killed: true
            }
          }
        })
      )

      await vi.waitFor(() => {
        expect(
          notifications.some(
            (n) =>
              n.sessionId === rootId &&
              n.update.sessionUpdate === 'subagent_update' &&
              n.update.sessionId === workerTwo &&
              n.update.state?.state === 'idle' &&
              n.update.state.stopReason === 'cancelled'
          )
        ).toBe(true)
      })

      const workerOneCancelled = notifications.some(
        (n) =>
          n.sessionId === rootId &&
          n.update.sessionUpdate === 'subagent_update' &&
          n.update.sessionId === workerOne &&
          n.update.state?.state === 'idle' &&
          n.update.state.stopReason === 'cancelled'
      )
      expect(workerOneCancelled).toBe(false)

      session.close!()
    } finally {
      await rm(brainDir, { recursive: true, force: true })
    }
  })

  it('links sharded swarm add workers and rejects non-UUID paths in createAntigravitySwarmWatcher', () => {
    const rootId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const shardOne = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const shardTwo = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const notifications: AcpSessionNotification[] = []
    let emitSwarm: ((event: AntigravitySwarmEvent) => void) | undefined

    const watchSwarmMock = vi.fn((_sessionId: string, onEvent: (event: AntigravitySwarmEvent) => void) => {
      emitSwarm = onEvent
      return vi.fn()
    })
    const watchTranscriptMock = vi.fn(() => vi.fn())
    const bridge = new AntigravitySubagentBridge(
      rootId,
      (note) => notifications.push(note),
      watchTranscriptMock,
      watchSwarmMock
    )

    bridge.observeUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-sharded',
      title: 'swarm',
      name: 'swarm',
      rawInput: { action: 'add', name: 'slice', brief: 'Audit each slice', tasks: ['a', 'b'] }
    })

    emitSwarm?.({
      kind: 'members',
      title: 'Sharded Audit',
      members: [
        {
          name: 'slice-1',
          conversationId: shardOne,
          role: 'worker',
          phase: 'RUNNING',
          wakeMode: 'working',
          killed: false
        },
        {
          name: 'slice-2',
          conversationId: shardTwo,
          role: 'worker',
          phase: 'RUNNING',
          wakeMode: 'working',
          killed: false
        }
      ]
    })

    expect(notifications).toContainEqual({
      sessionId: rootId,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-sharded',
        content: [
          { type: 'session', sessionId: shardOne },
          { type: 'session', sessionId: shardTwo }
        ]
      }
    })
    bridge.close()

    const badWatcher = createAntigravitySwarmWatcher('/tmp/unused', 15)
    const onEvent = vi.fn()
    const stop = badWatcher('../escape', onEvent)
    stop()
    expect(onEvent).not.toHaveBeenCalled()
  })

  it('arms wake transcript watcher on swarm calls and closes post-settle continuation when swarm_wait parks', async () => {
    const rootId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const emit = (frame: object) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
    const notify = (update: object) => emit({ method: 'session/update', params: { sessionId: rootId, update } })
    const prompts: Array<number | string> = []
    stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().trim().split('\n')) {
        if (!line) continue
        const msg = JSON.parse(line) as { id?: number | string; method?: string }
        if (msg.method === 'initialize' && msg.id != null) {
          emit({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })
        } else if (msg.method === 'session/new' && msg.id != null) {
          emit({ id: msg.id, result: { sessionId: rootId } })
        } else if (msg.method === 'session/prompt' && msg.id != null) {
          prompts.push(msg.id)
        }
      }
    })

    const transcriptListeners: Array<(lines: readonly string[]) => void> = []
    const watchMock = vi.fn((sessionId: string, onLines: (lines: readonly string[]) => void) => {
      if (sessionId === rootId) transcriptListeners.push(onLines)
      return vi.fn()
    })
    const pushRootLines = (lines: readonly string[]) => {
      for (const listener of transcriptListeners) listener(lines)
    }

    const nativeTurns: Array<{ state: string }> = []
    const client = connectAcpStdio(stdin, stdout, {
      clientInfo: { name: 'fixture', version: '0.0.0' },
      backendId: runtimeId<'backend'>('antigravity-acp'),
      closeAndJoin: async () => {
        stdin.destroy()
        stdout.destroy()
      },
      report: (error) => {
        throw error
      },
      callbacks: {},
      events: {
        opened() {},
        nativeTurn(event) {
          nativeTurns.push({ state: event.state })
          return true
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
      },
      harness: createAntigravityAdapter({ watchTranscript: watchMock })
    })

    try {
      const session = await (await client.initialize()).create({ cwd: '/fixture', mcpServers: [] }, async () => {})
      const p1 = session.acp.runPrompt({
        inputId: runtimeId<'input'>('t1'),
        content: [{ type: 'text', text: '/swarm audit' }]
      })
      await vi.waitFor(() => expect(prompts).toHaveLength(1))
      notify({
        sessionUpdate: 'tool_call',
        toolCallId: 'swarm-add-1',
        name: 'swarm',
        title: 'swarm',
        rawInput: { action: 'add', name: 'auditor', brief: 'Audit repo' },
        status: 'completed'
      })
      emit({ id: prompts[0], result: { stopReason: 'end_turn' } })
      await p1
      expect(watchMock).toHaveBeenCalled()

      // Worker wakes coordinator post-settle, coordinator reads board and parks via swarm_wait.
      notify({
        sessionUpdate: 'tool_call',
        toolCallId: 'read-board-1',
        name: 'read_board',
        title: 'read_board',
        status: 'completed'
      })
      notify({
        sessionUpdate: 'tool_call',
        toolCallId: 'wait-1',
        name: 'swarm_wait',
        title: 'swarm_wait',
        status: 'completed'
      })
      await vi.waitFor(() => expect(nativeTurns).toEqual([{ state: 'started' }]))

      pushRootLines([
        JSON.stringify({
          type: 'SYSTEM_MESSAGE',
          content:
            '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-28T11:23:32Z sender=system priority=MESSAGE_PRIORITY_HIGH content=[swarm] new board message #7\n</SYSTEM_MESSAGE>'
        }),
        JSON.stringify({
          type: 'GENERIC',
          status: 'DONE',
          content:
            'Created At: 2026-12-28T19:23:42+08:00\nCompleted At: 2026-12-28T19:23:42+08:00\nWaiting for any message posted after #7.'
        })
      ])
      expect(nativeTurns).toEqual([{ state: 'started' }, { state: 'finished' }])
    } finally {
      await client.shutdown()
    }
  })

  it('tracks plan.json thread metadata and nested worker->helper swarm spawns', async () => {
    const brainDir = await mkdtemp(path.join(os.tmpdir(), 'agy-swarm-graph-'))
    const rootId = '11111111-1111-4111-8111-111111111111'
    const workerId = '22222222-2222-4222-8222-222222222222'
    const helperId = '33333333-3333-4333-8333-333333333333'
    const swarmDir = path.join(brainDir, rootId, '.system_generated', 'swarm')
    await mkdir(swarmDir, { recursive: true })

    try {
      const notifications: AcpSessionNotification[] = []
      const transcriptListeners = new Map<string, (lines: readonly string[]) => void>()
      const watchTranscriptMock = vi.fn((sessionId: string, onLines: (lines: readonly string[]) => void) => {
        transcriptListeners.set(sessionId, onLines)
        return () => {
          transcriptListeners.delete(sessionId)
        }
      })
      const bridge = new AntigravitySubagentBridge(
        rootId,
        (note) => notifications.push(note),
        watchTranscriptMock,
        createAntigravitySwarmWatcher(brainDir, 15)
      )

      try {
        bridge.observeUpdate({
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-worker',
          title: 'swarm',
          name: 'swarm',
          rawInput: { action: 'add', name: 'impl-api', brief: 'Implement API' }
        })

        await writeFile(
          path.join(swarmDir, 'plan.json'),
          JSON.stringify({
            goal: { title: 'Ship API', line: 'Complete API endpoints' },
            tasks: { 'impl-api': 'Implement API' },
            threads: [{ id: 't-api', title: 'API track', tasks: ['impl-api', 'api-helper'] }]
          })
        )
        await writeFile(
          path.join(swarmDir, 'members.json'),
          JSON.stringify({
            title: 'API Swarm',
            members: {
              coordinator: {
                conversation_id: rootId,
                role: 'coordinator',
                phase: 'RUNNING',
                wake_mode: 'mentions',
                killed: false
              },
              'impl-api': {
                conversation_id: workerId,
                role: 'worker',
                model: 'Gemini Neon (High)',
                phase: 'RUNNING',
                wake_mode: 'working',
                killed: false
              }
            }
          })
        )

        await vi.waitFor(() => {
          expect(
            notifications.some(
              (n) =>
                n.sessionId === rootId &&
                n.update.sessionUpdate === 'subagent_update' &&
                n.update.sessionId === workerId &&
                (n.update._meta as Record<string, unknown> | undefined)?.['cherry.swarm'] !== undefined
            )
          ).toBe(true)
        })

        const workerMetaUpdate = notifications.find(
          (n) =>
            n.sessionId === rootId &&
            n.update.sessionUpdate === 'subagent_update' &&
            n.update.sessionId === workerId &&
            Boolean((n.update._meta as Record<string, Record<string, unknown>> | undefined)?.['cherry.swarm']?.groupId)
        )
        expect(workerMetaUpdate?.update._meta).toMatchObject({
          'cherry.swarm': {
            model: 'Gemini Neon (High)',
            groupId: 't-api',
            groupTitle: 'API track'
          }
        })

        // Worker spawns a helper via swarm(action: 'add') in its own transcript.
        await vi.waitFor(() => expect(transcriptListeners.has(workerId)).toBe(true))
        transcriptListeners.get(workerId)?.([
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            tool_calls: [
              {
                name: 'swarm',
                args: { action: 'add', name: 'api-helper', brief: 'Check edge cases' }
              }
            ]
          }),
          JSON.stringify({
            type: 'GENERIC',
            status: 'DONE',
            content: JSON.stringify({
              status: 'added',
              name: 'api-helper',
              conversation_id: helperId,
              model_display_name: 'Gemini Carbon (Medium)'
            })
          })
        ])

        await writeFile(
          path.join(swarmDir, 'members.json'),
          JSON.stringify({
            title: 'API Swarm',
            members: {
              coordinator: {
                conversation_id: rootId,
                role: 'coordinator',
                phase: 'RUNNING',
                wake_mode: 'mentions',
                killed: false
              },
              'impl-api': {
                conversation_id: workerId,
                role: 'worker',
                model: 'Gemini Neon (High)',
                phase: 'RUNNING',
                wake_mode: 'working',
                killed: false
              },
              'api-helper': {
                conversation_id: helperId,
                role: 'worker',
                model: 'Gemini Carbon (Medium)',
                phase: 'RUNNING',
                wake_mode: 'working',
                killed: false
              }
            }
          })
        )

        await vi.waitFor(() => {
          expect(
            notifications.some(
              (n) =>
                n.sessionId === workerId &&
                n.update.sessionUpdate === 'subagent_update' &&
                n.update.sessionId === helperId
            )
          ).toBe(true)
        })
      } finally {
        bridge.close()
      }
    } finally {
      await rm(brainDir, { recursive: true, force: true })
    }
  })
})
