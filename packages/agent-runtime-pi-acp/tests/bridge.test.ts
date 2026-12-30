import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'

import { client, type CreateElicitationRequest, ndJsonStream } from '@agentclientprotocol/sdk'
import { expect, it } from 'vitest'

import { runtimeId } from '@cherrystudio/agent-runtime'
import { connectAcpStdio, type AcpSessionEvents } from '@cherrystudio/agent-runtime-acp/v1'

import { piAcpAdapter } from '../src/adapter'

async function startBridge(compaction = false) {
  const root = await mkdtemp(path.join(tmpdir(), 'pi-adapter-contract-'))
  const fixture = fileURLToPath(new URL('./fixtures/piRpc.mjs', import.meta.url))
  await mkdir(path.join(root, 'agent'))
  await writeFile(path.join(root, 'agent', 'settings.json'), JSON.stringify({ quietStartup: true }))
  const entry = process.env.PI_ADAPTER_TEST_ENTRY || createRequire(import.meta.url).resolve('pi-acp')
  const statsLog = path.join(root, 'stats.log')
  const entriesLog = path.join(root, 'entries.log')
  const child = spawn(process.execPath, [entry], {
    env: {
      ...process.env,
      HOME: root,
      PI_CODING_AGENT_DIR: path.join(root, 'agent'),
      PI_ACP_PI_COMMAND: fixture,
      PI_FIXTURE_STATS_LOG: statsLog,
      PI_FIXTURE_ENTRIES_LOG: entriesLog,
      ...(compaction && { PI_ACP_COMPACTION_EVENTS: '1' })
    },
    stdio: ['pipe', 'pipe', 'pipe']
  })
  return { root, statsLog, entriesLog, child }
}

// oxlint-disable-next-line native-platform/explicit-tags -- The bridge fixture launches a POSIX executable.
it.skipIf(process.platform === 'win32')('sends manual and automatic Pi summaries as timeline updates', async () => {
  const { root, child } = await startBridge(true)
  const summaries: string[] = []
  const replyText: string[] = []
  const connection = client({ name: 'cherry-test' })
    .onNotification('session/update', ({ params: { update } }) => {
      if (update.sessionUpdate === 'compaction_update' && update.status === 'completed') {
        for (const block of update.summary ?? []) {
          if (block.type === 'text') summaries.push(block.text)
        }
      }
      if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
        replyText.push(update.content.text)
      }
    })
    .connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>))
  try {
    await connection.agent.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { session: { compaction: {} } }
    })
    const { sessionId } = await connection.agent.request('session/new', { cwd: root, mcpServers: [] })
    for (const text of ['/compact', 'auto-compact']) {
      await connection.agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] })
    }
    expect(summaries).toEqual(['## Retained Pi workspace', '## Automatic Pi summary'])
    expect(replyText.join('\n')).not.toContain('## Retained Pi workspace')
  } finally {
    connection.close()
    child.kill()
    await rm(root, { recursive: true, force: true })
  }
})

// oxlint-disable-next-line native-platform/explicit-tags -- The bridge fixture launches a POSIX executable.
it.skipIf(process.platform === 'win32').each([
  { method: 'input', forms: true, action: 'accept', value: '' },
  { method: 'editor', forms: true, action: 'accept', value: '  first\nsecond\n' },
  { method: 'editor', forms: true, action: 'decline' },
  { method: 'input', forms: true, action: 'cancel' },
  { method: 'input', forms: false, action: 'cancel' }
] as const)('answers the original Pi $method request (forms=$forms, action=$action)', async (scenario) => {
  const { root, child } = await startBridge()
  const forms: CreateElicitationRequest[] = []
  const connection = client({ name: 'cherry-test' })
    .onRequest('elicitation/create', ({ params }) => {
      forms.push(params)
      return scenario.action === 'accept'
        ? { action: 'accept', content: { value: scenario.value } }
        : { action: scenario.action }
    })
    .connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>))
  try {
    await connection.agent.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: scenario.forms ? { elicitation: { form: {} } } : {}
    })
    const { sessionId } = await connection.agent.request('session/new', { cwd: root, mcpServers: [] })
    await connection.agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: scenario.method }] })
    if (scenario.forms) {
      expect(forms).toHaveLength(1)
      expect(forms[0]).toMatchObject({
        mode: 'form',
        sessionId,
        message: 'Release notes',
        requestedSchema: {
          properties: {
            value: scenario.method === 'editor' ? { default: 'first\nsecond' } : { description: 'Enter notes' }
          },
          required: ['value']
        }
      })
    } else expect(forms).toEqual([])
    expect(JSON.parse(await readFile(path.join(root, 'ui-response.json'), 'utf8'))).toEqual({
      type: 'extension_ui_response',
      id: 'extension-dialog',
      ...(scenario.action === 'accept' ? { value: scenario.value } : { cancelled: true })
    })
  } finally {
    connection.close()
    child.kill()
    await rm(root, { recursive: true, force: true })
  }
})

// oxlint-disable-next-line native-platform/explicit-tags -- The bridge fixture launches a POSIX executable.
it.skipIf(process.platform === 'win32')(
  'reports final Pi failures without misclassifying recovered retries',
  async () => {
    const { root, statsLog, child } = await startBridge()
    const reads = async () => (await readFile(statsLog, 'utf8')).trim().split('\n').length
    const commandsReady = Promise.withResolvers<void>()
    let onRunning: (() => void) | undefined
    const connection = client({ name: 'cherry-test' })
      .onNotification('session/update', ({ params }) => {
        if (params.update.sessionUpdate === 'available_commands_update') commandsReady.resolve()
        if (
          params.update.sessionUpdate === 'session_info_update' &&
          params.update._meta?.piAcp &&
          (params.update._meta.piAcp as { running?: boolean }).running
        )
          onRunning?.()
      })
      .connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>))
    try {
      const handshake = await connection.agent.request('initialize', { protocolVersion: 1, clientCapabilities: {} })
      const session = await connection.agent.request('session/new', { cwd: root, mcpServers: [] })
      await commandsReady.promise
      const prompt = (text: string) =>
        connection.agent.request('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text }] })
      await expect(prompt('request-error')).rejects.toThrow('Fixture RPC rejected prompt')
      await expect(prompt('error')).rejects.toThrow('Fixture provider rejected the model')
      await expect(prompt('retry-success')).resolves.toMatchObject({
        stopReason: 'end_turn',
        usage: {
          inputTokens: 5526,
          outputTokens: 150,
          totalTokens: 5676,
          cachedReadTokens: 0,
          cachedWriteTokens: 5523,
          thoughtTokens: 116
        }
      })
      await expect(prompt('length')).resolves.toMatchObject({ stopReason: 'max_tokens' })
      await expect(prompt('normal')).resolves.toMatchObject({
        stopReason: 'end_turn',
        usage: {
          inputTokens: 5526,
          outputTokens: 150,
          totalTokens: 5676,
          cachedReadTokens: 0,
          cachedWriteTokens: 5523,
          thoughtTokens: 116
        }
      })
      const context = piAcpAdapter.bind({
        agent: connection.agent,
        agentCapabilities: handshake.agentCapabilities,
        sessionId: session.sessionId,
        newSessionMetadata: session._meta,
        currentModel: () => 'test/fixture'
      })
      if (!context.contextAfterPrompt || !context.inspectContextUsage)
        throw new Error('Bundled Pi bridge did not advertise context usage')
      const observedPrompt = (text: string) =>
        connection.agent.request('session/prompt', {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text }],
          _meta: context.promptMeta
        })
      const before = await reads()
      const multiple = await observedPrompt('multiple')
      expect(multiple).toMatchObject({ usage: { inputTokens: 11052 } })
      expect(context.contextAfterPrompt(multiple, 'reply')).toMatchObject({
        model: 'test/fixture',
        revision: 'reply',
        contextWindow: 16000,
        basis: 'last-request',
        used: { tokens: 5526, precision: 'reported' }
      })
      expect(await reads()).toBe(before)
      await expect(context.inspectContextUsage()).resolves.toMatchObject({
        status: 'confirmed',
        value: { basis: 'current-context', used: { tokens: 7000 } }
      })
      expect(await reads()).toBe(before + 1)
      expect(context.contextAfterPrompt(await observedPrompt('compacted'), 'reply')).toBeUndefined()
      expect(await reads()).toBe(before + 2)
      const running = new Promise<void>((resolve) => {
        onRunning = resolve
      })
      const cancelled = prompt('cancel')
      await running
      await connection.agent.notify('session/cancel', { sessionId: session.sessionId })
      await expect(cancelled).resolves.toMatchObject({ stopReason: 'cancelled' })
    } finally {
      connection.close()
      child.kill()
      await rm(root, { recursive: true, force: true })
    }
  },
  20000
)

// oxlint-disable-next-line native-platform/explicit-tags -- The bridge fixture launches a POSIX executable.
it.skipIf(process.platform === 'win32')(
  'emits standard ACP cursor_update per turn and supports head and turn-bounded session/fork across workspaces',
  async () => {
    const { root, entriesLog, child } = await startBridge()
    const childCwd = path.join(root, 'worktree-child')
    await mkdir(childCwd, { recursive: true })
    const replayedAssistantTexts: string[] = []
    const noopEvents = (capture?: string[]): AcpSessionEvents => ({
      opened() {},
      content(kind, block) {
        if (capture && kind === 'text' && block.type === 'text') capture.push(block.text)
      },
      tool() {},
      plan() {},
      title() {},
      notice() {},
      usage() {},
      commands() {},
      options() {},
      compaction() {}
    })
    const errors: unknown[] = []
    const runtime = connectAcpStdio(child.stdin, child.stdout, {
      backendId: runtimeId<'backend'>('pi-acp-test'),
      clientInfo: { name: 'cherry-test', version: '1.0.0' },
      callbacks: {},
      events: 'per-session',
      harness: piAcpAdapter,
      closeAndJoin: async () => {
        child.kill()
      },
      report: (error) => errors.push(error)
    })
    try {
      const initialized = await runtime.initialize(noopEvents())
      expect(initialized.forkCapabilities.supported).toBe(true)
      expect(initialized.fork).toBeTypeOf('function')

      const sourceHandle = await initialized.create({ cwd: root, mcpServers: [] }, async () => {})
      await sourceHandle.acp.runPrompt({
        inputId: runtimeId<'input'>('t1'),
        content: [{ type: 'text', text: 'first turn' }]
      })
      const turn1Cursor = sourceHandle.acp.readForkCursor?.()
      expect(turn1Cursor).toBeTruthy()

      await sourceHandle.acp.runPrompt({
        inputId: runtimeId<'input'>('t2'),
        content: [{ type: 'text', text: 'second turn' }]
      })
      const turn2Cursor = sourceHandle.acp.readForkCursor?.()
      expect(turn2Cursor).toBeTruthy()
      expect(turn2Cursor).not.toBe(turn1Cursor)

      // Turn-bounded historical fork at turn 1 into a different workspace.
      const historicalFork = await initialized.fork!(childCwd, sourceHandle.thread.id, { cursorId: turn1Cursor })
      expect(historicalFork.sessionId).toBeTruthy()
      expect(historicalFork.sessionId).not.toBe(sourceHandle.thread.id)

      // Head fork without cursorId preserves both turns.
      const headFork = await initialized.fork!(root, sourceHandle.thread.id)
      expect(headFork.sessionId).toBeTruthy()
      expect(headFork.sessionId).not.toBe(sourceHandle.thread.id)
      expect(headFork.sessionId).not.toBe(historicalFork.sessionId)

      // Subsequent cursor reads use incremental `since` instead of transferring the full transcript on every turn.
      const entryReads = (await readFile(entriesLog, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { since: string | null })
      expect(entryReads).toEqual([{ since: null }, { since: turn1Cursor }, { since: turn2Cursor }])

      // Invalid cursorId rejects with -32602 instead of silently falling back to head.
      await expect(
        initialized.fork!(childCwd, sourceHandle.thread.id, { cursorId: 'nonexistent-cursor' })
      ).rejects.toMatchObject({ code: -32602 })

      // Unknown sessionId rejects with -32002.
      await expect(initialized.fork!(childCwd, 'missing-session-id')).rejects.toMatchObject({ code: -32002 })

      // Verify the branched Pi v3 JSONL under childCwd contains ONLY turn 1 (turn 2 excluded) and preserves lineage.
      const safeChildPath = `--${path
        .resolve(childCwd)
        .replace(/^[/\\]/, '')
        .replace(/[/\\:]/g, '-')}--`
      const childSessionDir = path.join(root, 'agent', 'sessions', safeChildPath)
      const childFiles = (await readdir(childSessionDir)).filter((name) => name.includes(historicalFork.sessionId))
      expect(childFiles).toHaveLength(1)
      const branchedLines = (await readFile(path.join(childSessionDir, childFiles[0]), 'utf8'))
        .trim()
        .split('\n')
        .map(
          (line) =>
            JSON.parse(line) as {
              type: string
              id?: string
              cwd?: string
              parentSession?: string
              message?: { role?: string; content?: string }
            }
        )
      expect(branchedLines[0]).toMatchObject({
        type: 'session',
        id: historicalFork.sessionId,
        cwd: childCwd
      })
      expect(branchedLines[0].parentSession).toBeTruthy()
      const branchedTexts = branchedLines
        .filter((entry) => entry.type === 'message')
        .map((entry) => entry.message?.content ?? '')
      expect(branchedTexts).toEqual(['first turn', 'Reply to: first turn'])

      // Loading the turn-1 forked session into a live handle succeeds and emits a fresh cursor on follow-up turns.
      const replayInit = await runtime.initialize(noopEvents(replayedAssistantTexts))
      const loadedChild = await replayInit.restore!(
        { sessionId: historicalFork.sessionId, cwd: childCwd, mcpServers: [] },
        async () => {}
      )
      await loadedChild.acp.runPrompt({
        inputId: runtimeId<'input'>('t3'),
        content: [{ type: 'text', text: 'branched follow-up' }]
      })
      const childCursor = loadedChild.acp.readForkCursor?.()
      expect(childCursor).toBeTruthy()
      expect(childCursor).not.toBe(turn1Cursor)
      expect(childCursor).not.toBe(turn2Cursor)
      await loadedChild.release()
      expect(errors).toEqual([])
    } finally {
      await runtime.shutdown()
      await rm(root, { recursive: true, force: true })
    }
  },
  20000
)
