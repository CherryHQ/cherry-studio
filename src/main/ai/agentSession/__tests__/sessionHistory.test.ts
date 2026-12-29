import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { beforeEach, expect, it } from 'vitest'

import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { replaceAgentSessionMessagePartsTx } from '@data/services/agentSessionMessageTree'
import { buildAgentUserContent, withAgentContext } from '@main/ai/runtime/agentUserContent'
import { prepareClaudeBranch, reserveClaudeBranchTx } from '@main/ai/runtime/claudeCode/claudeContext'
import { prepareDurableBranch } from '@main/ai/runtime/piDurable/durableContext'
import { MessageDataSchema, type CherryMessagePart } from '@shared/data/types/message'
import { createContextHandoffPart } from '@shared/data/types/uiParts'

import { applyNativeSubmissionResult, prepareNativeSubmission } from '../nativeSubmission'
import { readHistoryFilePartsForImageLimit, readSessionHistory } from '../sessionHistory'

const dbh = setupTestDatabase()
let head: string
let sibling: string
beforeEach(() => {
  dbh.db
    .insert(agentTable)
    .values({ id: 'agent', type: 'pi-durable', name: 'Agent', instructions: '', orderKey: 'a0' })
    .run()
  dbh.db
    .insert(agentWorkspaceTable)
    .values({ id: 'work', type: 'user', name: 'Work', path: '/test', orderKey: 'a0' })
    .run()
  dbh.db
    .insert(agentSessionTable)
    .values({ id: 'session', agentId: 'agent', workspaceId: 'work', name: 'History', orderKey: 'a0' })
    .run()
  save('user', [{ type: 'text', text: 'Remember mango' }])
  const user = save('user', [{ type: 'text', text: 'Second question' }])
  head = save('assistant', [
    { type: 'reasoning', text: 'Historical reasoning step', state: 'done' },
    {
      type: 'dynamic-tool',
      toolCallId: randomUUID(),
      toolName: 'search',
      state: 'output-available',
      input: { queries: ['mango'] },
      output: { results: [], status: 'FINISHED' }
    },
    { type: 'text', text: 'Mango recorded' }
  ]).id
  sibling = randomUUID()
  dbh.db
    .insert(agentSessionMessageTable)
    .values({
      id: sibling,
      sessionId: 'session',
      parentId: user.id,
      role: 'assistant',
      status: 'success',
      data: {}
    })
    .run()
  replaceAgentSessionMessagePartsTx(dbh.db, {
    sessionId: 'session',
    messageId: sibling,
    parts: [{ type: 'text', text: 'Sibling banana' }],
    timestampMs: Date.now()
  })
})

function save(role: 'user' | 'assistant', parts: CherryMessagePart[]) {
  return messages.saveMessage({ sessionId: 'session', message: { role, status: 'success', data: { parts } } })
}

it('rebuilds the selected prefix without import metadata, preserving consecutive user messages and tool records', async () => {
  const current = save('user', [{ type: 'text', text: 'Continue' }])
  const context = await readSessionHistory('session', current.id)
  const content = buildAgentUserContent(current, context)
  expect(content.indexOf('Remember mango')).toBeLessThan(content.indexOf('Second question'))
  expect(content.indexOf('Second question')).toBeLessThan(content.indexOf('Mango recorded'))
  expect(content).toContain('"role":"user"')
  expect(content).toContain('"role":"assistant"')
  expect(content).toContain('"queries":["mango"]')
  expect(content).toContain('"output":{"results":[],"status":"FINISHED"}')
  expect(content).toContain('Historical reasoning step')
  expect(content).not.toContain('Sibling banana')
  expect(content.endsWith('Continue')).toBe(true)
  expect(messages.getSessionMessage('session', current.id).data.parts).toEqual([{ type: 'text', text: 'Continue' }])
})

it.each([
  {
    output: { exitCode: 0, path: '/tmp/report.md', resourceId: 'report-42' },
    expected: '"output":{"exitCode":0,"path":"/tmp/report.md","resourceId":"report-42"}'
  },
  { output: 'Created report-42', expected: '"output":"Created report-42"' },
  { output: 0, expected: '"output":0' },
  { output: false, expected: '"output":false' },
  { output: null, expected: '"output":null' }
])('preserves a short historical result unchanged: $expected', async ({ output, expected }) => {
  save('assistant', [
    { type: 'dynamic-tool', toolCallId: 'short-result', toolName: 'run', state: 'output-available', input: {}, output }
  ])
  const current = save('user', [{ type: 'text', text: 'Continue' }])
  const content = buildAgentUserContent(current, await readSessionHistory('session', current.id))
  expect(content).toContain(expected)
})

it('keeps bounded inline and persisted tool excerpts while preserving stored history', async () => {
  const parts: CherryMessagePart[] = [
    {
      type: 'dynamic-tool',
      toolCallId: 'search-call',
      toolName: 'search',
      state: 'output-available',
      input: { queries: ['historical query'] },
      output: {
        title: 'SEARCH_HEAD_FINDING',
        snippet: 'x'.repeat(10_000) + 'INLINE_MIDDLE_ONLY' + 'y'.repeat(10_000),
        url: 'https://example.test/search-tail'
      }
    },
    {
      type: 'tool-read_file',
      toolCallId: 'read-call',
      state: 'output-available',
      input: { path: 'notes.txt' },
      output: {
        $persistedToolOutput: {
          fileEntryId: randomUUID(),
          vfsFilename: 'stored-output.txt',
          head: 'STORED_OUTPUT_HEAD',
          tail: 'STORED_OUTPUT_TAIL',
          totalChars: 100_000,
          totalLines: 1000,
          shape: 'text'
        }
      }
    },
    {
      type: 'dynamic-tool',
      toolCallId: 'shell-output',
      toolName: 'shell',
      state: 'output-available',
      input: { command: 'generate report' },
      output:
        'SHELL_HEAD created report-42\n' +
        'x'.repeat(10_000) +
        'SHELL_MIDDLE_ONLY' +
        'y'.repeat(10_000) +
        '\nSHELL_TAIL exit code 0'
    },
    {
      type: 'dynamic-tool',
      toolCallId: 'failed-call',
      toolName: 'shell',
      state: 'output-error',
      input: { command: 'read missing-file' },
      errorText: 'File not found. ' + 'VERBOSE_ERROR_BODY'.repeat(1000)
    },
    { type: 'text', text: 'The answer already summarizes the useful findings.' }
  ]
  const original = save('assistant', parts)
  const current = save('user', [{ type: 'text', text: 'Continue from the findings' }])
  const content = buildAgentUserContent(current, await readSessionHistory('session', current.id))
  expect(content).toContain('"toolName":"search"')
  expect(content).toContain('"queries":["historical query"]')
  expect(content).toContain('"toolName":"read_file"')
  expect(content).toContain('"path":"notes.txt"')
  expect(content).toContain('"state":"output-error"')
  expect(content).toContain('File not found.')
  expect(content).toContain('The answer already summarizes the useful findings.')
  expect(content).toContain('SEARCH_HEAD_FINDING')
  expect(content).toContain('https://example.test/search-tail')
  expect(content).not.toContain('INLINE_MIDDLE_ONLY')
  expect(content).toContain('STORED_OUTPUT_HEAD')
  expect(content).toContain('STORED_OUTPUT_TAIL')
  expect(content).toContain('SHELL_HEAD created report-42')
  expect(content).toContain('SHELL_TAIL exit code 0')
  expect(content).not.toContain('SHELL_MIDDLE_ONLY')
  expect(content).toContain('Historical tool output truncated')
  expect(content).not.toContain('stored-output.txt')
  expect(content.length).toBeLessThan(5000)
  expect(messages.getSessionMessage('session', original.id).data.parts).toEqual(parts)
})

it('preserves persisted structured-result identities and excerpts without loading their blobs', async () => {
  const part: CherryMessagePart = {
    type: 'dynamic-tool',
    toolCallId: 'entities-call',
    toolName: 'read_resources',
    state: 'output-available',
    input: {},
    output: {
      $persistedToolOutput: {
        shape: 'entities',
        skeleton: [{ id: 'resource-42', path: '/tmp/resource.txt', content: 'PREVIEW_ONLY' }],
        blobRefs: [
          {
            key: '/0/content',
            fileEntryId: randomUUID(),
            vfsFilename: 'unavailable-blob.txt',
            head: 'ENTITY_HEAD',
            tail: 'ENTITY_TAIL',
            totalChars: 100_000,
            totalLines: 1000
          }
        ]
      }
    }
  }
  const historical = save('assistant', [part])
  const current = save('user', [{ type: 'text', text: 'Continue' }])
  const content = buildAgentUserContent(current, await readSessionHistory('session', current.id))
  expect(content).toContain('resource-42')
  expect(content).toContain('/tmp/resource.txt')
  expect(content).toContain('ENTITY_HEAD')
  expect(content).toContain('ENTITY_TAIL')
  expect(content).toContain('Historical tool output truncated')
  expect(content).not.toContain('unavailable-blob.txt')
  expect(content).not.toContain('PREVIEW_ONLY')
  expect(messages.getSessionMessage('session', historical.id).data.parts).toEqual([part])
})

it('reuses persisted text excerpts without cutting their line boundaries a second time', async () => {
  const head = 'h'.repeat(500)
  const tail = 'TAIL_FIRST_LINE\n' + 't'.repeat(970) + '\nTAIL_LAST_LINE'
  save('assistant', [
    {
      type: 'dynamic-tool',
      toolCallId: 'stored-lines',
      toolName: 'read',
      state: 'output-available',
      input: {},
      output: {
        $persistedToolOutput: {
          shape: 'text',
          fileEntryId: randomUUID(),
          vfsFilename: 'unavailable.txt',
          head,
          tail,
          totalChars: 100_000,
          totalLines: 1000
        }
      }
    }
  ])
  const current = save('user', [{ type: 'text', text: 'Continue' }])
  const content = buildAgentUserContent(current, await readSessionHistory('session', current.id))
  expect(content).toContain(head)
  expect(content).toContain('TAIL_FIRST_LINE')
  expect(content).toContain('TAIL_LAST_LINE')
  expect(content).toContain('Historical tool output truncated')
  expect(content).not.toContain('unavailable.txt')
})

it('keeps history available after warming a fresh native identity and stops rebuilding after native input', async () => {
  const context = prepareDurableBranch('session', head)
  contexts.bindContext(context.id, 'durable-thread-1')
  const current = save('user', [{ type: 'text', text: 'Continue' }])
  const history = await readSessionHistory('session', current.id, context.id)
  expect(history?.length).toBeGreaterThan(0)
  const draft = prepareNativeSubmission('session', current.id, context.id, {
    text: buildAgentUserContent(current, history),
    parts: current.data.parts
  })
  expect(draft.text).toContain('Mango recorded')
  expect(messages.getSessionMessage('session', current.id).data.parts).toEqual([{ type: 'text', text: 'Continue' }])
  const next = save('user', [{ type: 'text', text: 'Follow up' }])
  expect(await readSessionHistory('session', next.id, context.id)).toBeUndefined()
})

it('retains history across a local command whose reply owns the fresh context anchor and resume token', async () => {
  const local = save('user', [{ type: 'text', text: '/goal' }])
  const notice = save('assistant', [{ type: 'text', text: 'Local command notice' }])
  const context = prepareDurableBranch('session', notice.id)
  const draft = prepareNativeSubmission('session', local.id, context.id)
  applyNativeSubmissionResult('session', context.id, {
    status: 'acknowledged',
    inputId: draft.inputId,
    facts: ['locally-handled']
  })
  messages.saveMessage({
    sessionId: 'session',
    message: { id: local.id, role: local.role, status: local.status, data: local.data }
  })
  expect(messages.getSessionMessage('session', local.id).data).not.toHaveProperty('locallyHandled')
  const current = save('user', [{ type: 'text', text: 'Continue' }])
  const content = buildAgentUserContent(current, await readSessionHistory('session', current.id, context.id))
  expect(content).toContain('Mango recorded')
  expect(content).not.toContain('/goal')
  expect(content).not.toContain('Local command notice')
})

it('does not accept a caller-authored local-command marker as evidence of non-model input', async () => {
  const current = messages.saveMessage({
    sessionId: 'session',
    message: {
      role: 'user',
      status: 'success',
      data: MessageDataSchema.parse({ parts: [{ type: 'text', text: 'Real input' }], locallyHandled: true })
    }
  })
  const context = prepareDurableBranch('session', head)
  prepareNativeSubmission('session', current.id, context.id)
  const next = save('user', [{ type: 'text', text: 'Follow up' }])
  expect(await readSessionHistory('session', next.id, context.id)).toBeUndefined()
})

it('retains attachment metadata through the existing runtime input conversion without changing product parts', async () => {
  const image = resolve('managed', 'image.png')
  const file: CherryMessagePart = {
    type: 'file',
    url: pathToFileURL(image).href,
    filename: 'original.png',
    mediaType: 'image/png'
  }
  save('user', [file])
  const current = save('user', [{ type: 'text', text: 'Describe that image' }])
  const context = await readSessionHistory('session', current.id)
  expect(withAgentContext(current, context).data.parts).toContainEqual(file)
  const text = buildAgentUserContent(current, context)
  expect(text).toContain('original.png')
  expect(text).toContain(image)
  expect(current.data.parts).toEqual([{ type: 'text', text: 'Describe that image' }])
})

it('preserves native recovery when existing product history has a resume token', async () => {
  const ctx = prepareDurableBranch('session', head, 'missing-native-store')
  dbh.db.update(agentSessionMessageTable).set({ contextId: ctx.id }).where(eq(agentSessionMessageTable.id, head)).run()
  const current = save('user', [{ type: 'text', text: 'Continue' }])
  expect(await readSessionHistory('session', current.id)).toBeUndefined()
})

it('collects history file parts for pre-send image validation without the new row', () => {
  const file = {
    type: 'file',
    url: 'file:///workspace/a.png',
    filename: 'a.png',
    mediaType: 'image/png'
  } as unknown as CherryMessagePart
  const withFile = save('user', [file])
  const files = readHistoryFilePartsForImageLimit(dbh.db, 'session', withFile.id)
  expect(files).toContainEqual(file)
  // Native-anchored branches skip history (admitTurn validates fresh-send only).
  const nativeCtx = prepareDurableBranch('session', withFile.id)
  dbh.db
    .update(agentSessionMessageTable)
    .set({ contextId: nativeCtx.id })
    .where(eq(agentSessionMessageTable.id, withFile.id))
    .run()
  expect(readHistoryFilePartsForImageLimit(dbh.db, 'session', withFile.id)).toBeUndefined()
})

it('counts retained workspace images in a pending-handoff replay for image validation (inv_bf464e67c6e19019)', async () => {
  const png = (name: string) =>
    ({
      type: 'file',
      url: `file:///workspace/${name}`,
      filename: name,
      mediaType: 'image/png'
    }) as unknown as CherryMessagePart
  const first = png('first.png')
  const second = png('second.png')
  const withFiles = save('user', [first, second])
  const settled = save('assistant', [{ type: 'text', text: 'described' }])
  // The durable context that owns the files carries a pending handoff whose
  // cutoff is the settled head; production replay includes both PNGs.
  const durable = prepareDurableBranch('session', settled.id)
  dbh.db
    .update(agentSessionMessageTable)
    .set({ contextId: durable.id })
    .where(eq(agentSessionMessageTable.id, withFiles.id))
    .run()
  const replay = await readSessionHistory('session', settled.id, durable.id, true)
  expect(replay).toContainEqual(first)
  expect(replay).toContainEqual(second)
  // Same-runtime continuation reuses the handoff context: both files count.
  expect(readHistoryFilePartsForImageLimit(dbh.db, 'session', settled.id, { runtimeKind: 'pi-durable' })).toEqual([
    first,
    second
  ])
  // Switching to Claude prepares a fresh pending-handoff context at connect,
  // so the settled prefix replays there too instead of being suppressed.
  expect(readHistoryFilePartsForImageLimit(dbh.db, 'session', settled.id, { runtimeKind: 'claude-code' })).toEqual([
    first,
    second
  ])
  // Without a runtime/context hint the legacy marker suppression applies.
  expect(readHistoryFilePartsForImageLimit(dbh.db, 'session', settled.id)).toBeUndefined()
})

it('stops image-validation replay at the pending handoff cutoff', () => {
  const png = (name: string) =>
    ({
      type: 'file',
      url: `file:///workspace/${name}`,
      filename: name,
      mediaType: 'image/png'
    }) as unknown as CherryMessagePart
  const first = png('cutoff-first.png')
  const second = png('after-cutoff.png')
  const firstMessage = save('user', [first])
  const durable = prepareDurableBranch('session', firstMessage.id)
  dbh.db
    .update(agentSessionMessageTable)
    .set({ contextId: durable.id })
    .where(eq(agentSessionMessageTable.id, firstMessage.id))
    .run()
  save('user', [second])
  const settled = save('assistant', [{ type: 'text', text: 'described' }])
  expect(readHistoryFilePartsForImageLimit(dbh.db, 'session', settled.id, { runtimeKind: 'pi-durable' })).toEqual([
    first
  ])
  // The explicit reserved context (edit transactions) applies the same cutoff.
  expect(readHistoryFilePartsForImageLimit(dbh.db, 'session', settled.id, { contextId: durable.id })).toEqual([first])
})

it('counts retained marker rows under a reserved Claude edit context pending handoff (inv_d8548c424dbc0034)', async () => {
  // A non-forked Claude edit reserves a fresh pending-handoff context
  // inside the edit transaction; production replay under it includes the
  // retained prefix files even though they carry the source context's
  // markers. Edit-time validation must therefore run against that reserved
  // context — predicting from the pre-reservation branch suppresses the
  // files and rejects only after the replacement committed.
  const png = (name: string) =>
    ({
      type: 'file',
      url: `file:///workspace/${name}`,
      filename: name,
      mediaType: 'image/png'
    }) as unknown as CherryMessagePart
  const first = png('edit-first.png')
  const second = png('edit-second.png')
  const withFiles = save('user', [first, second])
  const settled = save('assistant', [{ type: 'text', text: 'described' }])
  const source = prepareClaudeBranch('session', '/test/claude', undefined, settled.id)
  dbh.db
    .update(agentSessionMessageTable)
    .set({ contextId: source.id })
    .where(eq(agentSessionMessageTable.id, withFiles.id))
    .run()
  const reserved = reserveClaudeBranchTx(dbh.db, 'session', settled.id, randomUUID(), source.id)
  expect(reserved.handoffStatus).toBe('pending')
  const replay = await readSessionHistory('session', settled.id, reserved.id, true)
  expect(replay).toContainEqual(first)
  expect(replay).toContainEqual(second)
  expect(readHistoryFilePartsForImageLimit(dbh.db, 'session', settled.id, { contextId: reserved.id })).toEqual([
    first,
    second
  ])
  // Without the reserved context the marker rows suppress replay — the
  // pre-reservation prediction that let the edit commit before rejection.
  expect(readHistoryFilePartsForImageLimit(dbh.db, 'session', settled.id)).toBeUndefined()
})

it('suppresses image-validation replay when the reusable context already submitted native input', async () => {
  const png = {
    type: 'file',
    url: 'file:///workspace/native-owned.png',
    filename: 'native-owned.png',
    mediaType: 'image/png'
  } as unknown as CherryMessagePart
  save('user', [png])
  const current = save('user', [{ type: 'text', text: 'Continue' }])
  const context = prepareDurableBranch('session', current.id)
  prepareNativeSubmission('session', current.id, context.id)
  expect(await readSessionHistory('session', current.id, context.id)).toBeUndefined()
  expect(
    readHistoryFilePartsForImageLimit(dbh.db, 'session', current.id, { runtimeKind: 'pi-durable' })
  ).toBeUndefined()
  expect(readHistoryFilePartsForImageLimit(dbh.db, 'session', current.id, { contextId: context.id })).toBeUndefined()
})

it('excludes history files before the last /clear boundary from image validation', () => {
  const file = {
    type: 'file',
    url: 'file:///workspace/before-clear.png',
    filename: 'before-clear.png',
    mediaType: 'image/png'
  } as unknown as CherryMessagePart
  save('user', [file])
  const cleared = save('user', [{ type: 'data-clear' } as unknown as CherryMessagePart])
  const after = save('user', [{ type: 'text', text: 'fresh start' }])
  expect(readHistoryFilePartsForImageLimit(dbh.db, 'session', after.id)).toEqual([])
  expect(readHistoryFilePartsForImageLimit(dbh.db, 'session', cleared.id)).toEqual([])
})

it.each(['pi-durable', 'claude-code'] as const)(
  'isolates unbound %s branches without changing their source messages or creating history checkpoints',
  (runtime) => {
    const prepare = (id: string) =>
      runtime === 'pi-durable'
        ? prepareDurableBranch('session', id)
        : prepareClaudeBranch('session', '/test/claude', undefined, id)
    const selected = prepare(head)
    const other = prepare(sibling)
    expect(selected.id).not.toBe(other.id)
    expect(selected.handoffCutoffMessageId).toBe(head)
    expect(other.handoffCutoffMessageId).toBe(sibling)
    expect(prepare(head).id).toBe(selected.id)
    expect(prepare(sibling).id).toBe(other.id)
    const historical = dbh.db
      .select()
      .from(agentSessionMessageTable)
      .all()
      .filter((row) => row.id === head || row.id === sibling)
    expect(historical.map((row) => row.data.runtimeAnchor)).toEqual([undefined, undefined])
  }
)

it('reads delta updates after afterMessageId, bypassing native-input early returns and stripping data-handoff', async () => {
  const hClaude = contexts.activateContext(
    prepareClaudeBranch('session', '/test/cc', 'cc-delta-1', head).id,
    'cc-delta-1'
  ).activated
  dbh.db
    .update(agentSessionMessageTable)
    .set({ contextId: hClaude.id })
    .where(eq(agentSessionMessageTable.id, head))
    .run()

  // Another agent handles turns after `head`, including a data-handoff part, locallyHandled turn, and pending reply.
  save('user', [
    { type: 'text', text: 'Delta question 1' },
    createContextHandoffPart({
      mode: 'full',
      fromAgent: { name: 'Claude' },
      toAgent: { id: 'ag-dur', name: 'Durable' }
    })
  ])
  const aDelta1 = save('assistant', [{ type: 'text', text: 'Delta answer 1' }])
  const uLocal = save('user', [{ type: 'text', text: '/goal' }])
  dbh.db
    .update(agentSessionMessageTable)
    .set({ data: { locallyHandled: true } })
    .where(eq(agentSessionMessageTable.id, uLocal.id))
    .run()
  save('assistant', [{ type: 'text', text: 'Local goal notice' }])
  const uPending = messages.saveMessage({
    sessionId: 'session',
    message: { role: 'user', status: 'pending', data: { parts: [{ type: 'text', text: 'Unsettled prompt' }] } }
  })
  expect(uLocal).toBeDefined()
  expect(uPending).toBeDefined()

  const nextUser = save('user', [{ type: 'text', text: 'Back to Claude' }])
  const delta = await readSessionHistory('session', nextUser.id, hClaude.id, false, { afterMessageId: head })
  expect(delta).toHaveLength(1)
  const text = delta![0].type === 'text' ? delta![0].text : ''
  expect(text).toContain('Conversation updates handled by another agent since your last turn')
  expect(text).toContain('End of conversation updates. Continue with the new user message below.')
  expect(text).toContain('Delta question 1')
  expect(text).toContain('Delta answer 1')
  expect(text).not.toContain('Remember mango')
  expect(text).not.toContain('Mango recorded')
  expect(text).not.toContain('data-handoff')
  expect(text).not.toContain('/goal')
  expect(text).not.toContain('Local goal notice')
  expect(text).not.toContain('Unsettled prompt')
  expect(text).not.toContain('Back to Claude')
  expect(aDelta1).toBeDefined()

  // Missing afterMessageId or afterMessageId before data-clear returns undefined.
  expect(
    await readSessionHistory('session', nextUser.id, hClaude.id, false, { afterMessageId: randomUUID() })
  ).toBeUndefined()
  const clearMsg = messages.saveMessage({
    sessionId: 'session',
    message: { role: 'system', status: 'success', data: { parts: [{ type: 'data-clear', data: {} }] } }
  })
  const afterClearUser = save('user', [{ type: 'text', text: 'Fresh after clear' }])
  expect(clearMsg).toBeDefined()
  expect(
    await readSessionHistory('session', afterClearUser.id, hClaude.id, false, { afterMessageId: head })
  ).toBeUndefined()
})

it('strips data-handoff in full mode and trims oversized history within maxTokens while keeping first user and newest turns', async () => {
  const firstUser = save('user', [
    { type: 'text', text: 'FIRST_USER_ANCHOR' },
    createContextHandoffPart({
      mode: 'full',
      fromAgent: { name: 'Old' },
      toAgent: { id: 'ag-2', name: 'New' }
    })
  ])
  expect(firstUser).toBeDefined()
  for (let i = 0; i < 6; i += 1) {
    save('user', [{ type: 'text', text: `TURN_${i}_USER_${'u'.repeat(180)}` }])
    save('assistant', [{ type: 'text', text: `TURN_${i}_ASSISTANT_${'a'.repeat(180)}` }])
  }
  const current = save('user', [{ type: 'text', text: 'CURRENT_UNTRUNCATED_PROMPT' }])

  // Full mode budget trim: keeps Remember mango (first user turn in session) + newest turns + omission marker.
  const fullHistory = await readSessionHistory('session', current.id, undefined, false, { maxTokens: 300 })
  const fullText = fullHistory?.[0].type === 'text' ? fullHistory[0].text : ''
  expect(fullText.length).toBeLessThanOrEqual(300 * 4)
  expect(fullText).toContain('Remember mango')
  expect(fullText).toContain('[Earlier turns omitted due to handoff context budget]')
  expect(fullText).toContain('TURN_5_ASSISTANT_')
  expect(fullText).not.toContain('TURN_0_USER_')
  expect(fullText).not.toContain('data-handoff')

  const content = buildAgentUserContent(current, fullHistory)
  expect(content).toContain('CURRENT_UNTRUNCATED_PROMPT')

  // Delta mode budget trim: keeps newest turns + omission marker without duplicating earlier anchor.
  const deltaHistory = await readSessionHistory('session', current.id, undefined, false, {
    afterMessageId: head,
    maxTokens: 250
  })
  const deltaText = deltaHistory?.[0].type === 'text' ? deltaHistory[0].text : ''
  expect(deltaText.length).toBeLessThanOrEqual(250 * 4)
  expect(deltaText).toContain('[Earlier turns omitted due to handoff context budget]')
  expect(deltaText).toContain('TURN_5_ASSISTANT_')
  expect(deltaText).not.toContain('FIRST_USER_ANCHOR')
})

it('does not replay product history into a fresh Pi Durable branch whose only input is locally handled (#30257)', async () => {
  dbh.db
    .insert(agentSessionTable)
    .values({ id: 'fresh-goal-session', agentId: 'agent', workspaceId: 'work', name: 'Fresh Goal', orderKey: 'a1' })
    .run()

  // Brand-new session with no prior history carries no reference-history flag or pending handoff.
  const ctx = prepareDurableBranch('fresh-goal-session')
  expect(ctx.handoffStatus).toBe('none')
  expect(ctx.handoffCutoffMessageId).toBeNull()
  expect(ctx.projectionState).toBeNull()

  const sessionId = 'fresh-goal-session'
  // Visible unbound product rows (no context binding, so hasContextModelInput stays false) reproduce
  // the stale full-history replay that previously followed auto-compaction.
  messages.saveMessage({
    sessionId,
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Earlier imported question' }] } }
  })
  messages.saveMessage({
    sessionId,
    message: {
      role: 'assistant',
      status: 'success',
      data: { parts: [{ type: 'text', text: 'Earlier imported answer' }] }
    }
  })

  // Goal Mode starts with a locally-handled /goal command bound to this fresh context, then native
  // assistant rounds owned by ctx.id; no ordinary user row binds to ctx, so hasContextModelInput is false.
  const goalCmd = messages.saveMessage({
    sessionId,
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: '/goal Ship the fix' }] } }
  })
  dbh.db
    .update(agentSessionMessageTable)
    .set({ inputContextId: ctx.id, data: { locallyHandled: true } })
    .where(eq(agentSessionMessageTable.id, goalCmd.id))
    .run()
  // The goal resume notice is a visible user row that is not locally handled; autonomous assistant
  // rows after it survive the local-command filter and carry the native context id.
  messages.saveMessage({
    sessionId,
    message: {
      role: 'user',
      status: 'success',
      data: { parts: [{ type: 'text', text: 'Goal resumed.' }] }
    }
  })
  const goalReply = messages.saveMessage({
    sessionId,
    nativeContextId: ctx.id,
    message: {
      role: 'assistant',
      status: 'success',
      data: { parts: [{ type: 'text', text: 'Completed goal round 1.' }] }
    }
  })
  expect(messages.hasContextModelInput(sessionId, ctx.id)).toBe(false)

  // A following slash command or ordinary user prompt must not serialize visible product history into N.
  expect(await readSessionHistory(sessionId, goalReply.id, ctx.id, true)).toBeUndefined()
  const followup = messages.saveMessage({
    sessionId,
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'hi' }] } }
  })
  expect(await readSessionHistory(sessionId, followup.id, ctx.id)).toBeUndefined()
})

it('omits UI-only fork markers and error metadata from reference history', async () => {
  save('assistant', [
    { type: 'data-agent-session-fork', data: { sourceSessionId: 'parent-session' } },
    { type: 'data-error', data: { name: 'Error', message: 'Rate limited' } },
    { type: 'text', text: 'Visible answer' }
  ])
  const current = save('user', [{ type: 'text', text: 'Continue' }])
  const content = buildAgentUserContent(current, await readSessionHistory('session', current.id))
  expect(content).toContain('Visible answer')
  expect(content).not.toContain('data-agent-session-fork')
  expect(content).not.toContain('Rate limited')
})

it('omits withdrawn paused user inputs from reference history', async () => {
  const paused = messages.saveMessage({
    sessionId: 'session',
    message: { role: 'user', status: 'paused', data: { parts: [{ type: 'text', text: 'WITHDRAWN_SECRET' }] } }
  })
  expect(paused.id).toBeTruthy()
  const current = save('user', [{ type: 'text', text: 'Continue' }])
  const content = buildAgentUserContent(current, await readSessionHistory('session', current.id))
  expect(content).not.toContain('WITHDRAWN_SECRET')
})
