import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { beforeEach, expect, it } from 'vitest'

import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable, agentSessionToolOutputTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import * as agentSessionMessageTree from '@data/services/agentSessionMessageTree'
import { replaceAgentSessionMessagePartsTx } from '@data/services/agentSessionMessageTree'
import { buildAgentUserContent } from '@main/ai/runtime/agentUserContent'
import { prepareClaudeBranch } from '@main/ai/runtime/claudeCode/claudeContext'
import { prepareDurableBranch } from '@main/ai/runtime/piDurable/durableContext'
import { loadGptO200kTokenizer } from '@main/ai/tokens/textTokenizer'
import { MessageDataSchema, type CherryMessagePart } from '@shared/data/types/message'
import type { Model } from '@shared/data/types/model'
import { ENDPOINT_TYPE } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { createContextHandoffPart } from '@shared/data/types/uiParts'

import { applyNativeSubmissionResult, prepareNativeSubmission } from '../nativeSubmission'
import {
  DEFAULT_HANDOFF_MAX_TOKENS,
  readSessionHistory,
  readSessionHistoryWithManifest,
  resolveHandoffTokenBudget
} from '../sessionHistory'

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

it('retains attachment paths in text, keeps bounded small/managed file parts, and drops oversized inline base64 file parts', async () => {
  const image = resolve('managed', 'image.png')
  const file: CherryMessagePart = {
    type: 'file',
    url: pathToFileURL(image).href,
    filename: 'original.png',
    mediaType: 'image/png'
  }
  const hugeInlineBase64: CherryMessagePart = {
    type: 'file',
    url: `data:image/png;base64,${'A'.repeat(80_000)}`,
    filename: 'huge-inline.png',
    mediaType: 'image/png'
  }
  save('user', [file, hugeInlineBase64])
  const current = save('user', [{ type: 'text', text: 'Describe that image' }])
  const context = await readSessionHistory('session', current.id)
  expect(context?.[0].type).toBe('text')
  const fileParts = (context ?? []).filter((part) => part.type === 'file')
  expect(fileParts).toEqual([file])
  const text = buildAgentUserContent(current, context)
  expect(text).toContain('original.png')
  expect(text).toContain(image)
  expect(text).toContain('huge-inline.png')
  expect(text).not.toContain('AAAA'.repeat(20))
  expect(current.data.parts).toEqual([{ type: 'text', text: 'Describe that image' }])
})

it('preserves native recovery when existing product history has a resume token', async () => {
  const ctx = prepareDurableBranch('session', head, 'missing-native-store')
  dbh.db.update(agentSessionMessageTable).set({ contextId: ctx.id }).where(eq(agentSessionMessageTable.id, head)).run()
  const current = save('user', [{ type: 'text', text: 'Continue' }])
  expect(await readSessionHistory('session', current.id)).toBeUndefined()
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

it('handles output-error tool parts whose errorText is missing without throwing (#27516)', async () => {
  save('assistant', [
    {
      type: 'dynamic-tool',
      toolCallId: 'err-no-text',
      toolName: 'bash',
      state: 'output-error',
      input: { command: 'ls' },
      errorText: undefined as unknown as string
    }
  ])
  const current = save('user', [{ type: 'text', text: 'Continue' }])
  const history = await readSessionHistory('session', current.id)
  expect(history).toHaveLength(1)
  const text = history?.[0].type === 'text' ? history[0].text : ''
  expect(text).toContain('"toolName":"bash"')
  expect(text).toContain('"state":"output-error"')
})

it('strips providerMetadata, base64 file URLs, UI noise parts, and truncates oversized tool inputs and reasoning by omitting the middle', async () => {
  save('assistant', [
    { type: 'step-start' },
    { type: 'data-compaction-anchor', data: { phase: 'agent-session', status: 'done' } },
    { type: 'data-runtime-status', data: { status: 'running' } } as unknown as CherryMessagePart,
    {
      type: 'reasoning',
      text:
        'REASONING_HEAD\n' + 'r'.repeat(4_000) + '\nREASONING_MIDDLE_ONLY\n' + 'z'.repeat(4_000) + '\nREASONING_TAIL',
      state: 'done',
      providerMetadata: { pi: { thinkingSignature: 'OPAQUE_THINKING_SIGNATURE_BLOB' } }
    },
    {
      type: 'dynamic-tool',
      toolCallId: 'write-call',
      toolName: 'write_file',
      state: 'output-available',
      input: {
        path: 'src/big.ts',
        content:
          'INPUT_HEAD_MARKER\n' +
          'x'.repeat(8_000) +
          '\nINPUT_MIDDLE_ONLY\n' +
          'y'.repeat(8_000) +
          '\nINPUT_TAIL_MARKER'
      },
      output: 'ok'
    },
    {
      type: 'file',
      mediaType: 'image/png',
      filename: 'inline.png',
      url: 'data:image/png;base64,' + 'A'.repeat(80_000)
    },
    {
      type: 'text',
      text: 'Final summary text',
      providerMetadata: { pi: { textSignature: 'OPAQUE_TEXT_SIGNATURE_BLOB' } }
    }
  ])
  const current = save('user', [{ type: 'text', text: 'Continue' }])
  const history = await readSessionHistory('session', current.id)
  expect(history).toHaveLength(1)
  const text = history?.[0].type === 'text' ? history[0].text : ''

  expect(text).toContain('REASONING_HEAD')
  expect(text).toContain('REASONING_TAIL')
  expect(text).not.toContain('REASONING_MIDDLE_ONLY')
  expect(text).toContain('INPUT_HEAD_MARKER')
  expect(text).toContain('INPUT_TAIL_MARKER')
  expect(text).not.toContain('INPUT_MIDDLE_ONLY')
  expect(text).toContain('inline.png')
  expect(text).not.toContain('AAAA'.repeat(20))
  expect(text).not.toContain('OPAQUE_THINKING_SIGNATURE_BLOB')
  expect(text).not.toContain('OPAQUE_TEXT_SIGNATURE_BLOB')
  expect(text).not.toContain('step-start')
  expect(text).not.toContain('data-compaction-anchor')
  expect(text).not.toContain('data-runtime-status')
  expect(text).toContain('Final summary text')
})

it('budgets CJK history with real BPE token counts instead of 4-chars-per-token', async () => {
  for (let i = 0; i < 12; i += 1) {
    save('user', [
      { type: 'text', text: `第${i}轮中文需求说明：${'需要重构交接上下文裁剪逻辑并避免超限。'.repeat(20)}` }
    ])
    save('assistant', [
      { type: 'text', text: `第${i}轮中文分析结果：${'已完成代码检查并定位到字符估算偏差问题。'.repeat(20)}` }
    ])
  }
  const current = save('user', [{ type: 'text', text: '继续' }])
  const maxTokens = 400
  const history = await readSessionHistory('session', current.id, undefined, false, { maxTokens })
  const text = history?.[0].type === 'text' ? history[0].text : ''
  const tokenizer = await loadGptO200kTokenizer()
  expect(tokenizer.count(text)).toBeLessThanOrEqual(maxTokens)
  expect(text).toContain('[Earlier turns omitted due to handoff context budget]')
  expect(text).toContain('第11轮中文分析结果')
})

it('omits middle steps inside an oversized newest assistant turn instead of dropping the entire turn', async () => {
  const manySteps: CherryMessagePart[] = [
    { type: 'text', text: 'FIRST_STEP_INTENT' },
    ...Array.from({ length: 30 }, (_, index) => ({
      type: 'dynamic-tool' as const,
      toolCallId: `tool-${index}`,
      toolName: 'search_code',
      state: 'output-available' as const,
      input: { query: `MIDDLE_STEP_QUERY_${index}_${'q'.repeat(120)}` },
      output: `MIDDLE_STEP_OUTPUT_${index}_${'o'.repeat(200)}`
    })),
    { type: 'text', text: 'FINAL_STEP_CONCLUSION: root cause fixed in sessionHistory.ts' }
  ]
  save('assistant', manySteps)
  const current = save('user', [{ type: 'text', text: 'Next step' }])
  const maxTokens = 450
  const history = await readSessionHistory('session', current.id, undefined, false, { maxTokens })
  const text = history?.[0].type === 'text' ? history[0].text : ''
  const tokenizer = await loadGptO200kTokenizer()
  expect(tokenizer.count(text)).toBeLessThanOrEqual(maxTokens)
  expect(text).toContain('FINAL_STEP_CONCLUSION')
  expect(text).toContain('[Middle steps omitted due to handoff context budget]')
  expect(text).not.toContain('MIDDLE_STEP_OUTPUT_15_')
})

it('head-tail truncates a single giant text message rather than dropping it', async () => {
  save('assistant', [
    {
      type: 'text',
      text: 'GIANT_START_ANCHOR\n' + 'lorem ipsum dolor sit amet '.repeat(1_200) + '\nGIANT_END_CONCLUSION'
    }
  ])
  const current = save('user', [{ type: 'text', text: 'Continue' }])
  const maxTokens = 350
  const history = await readSessionHistory('session', current.id, undefined, false, { maxTokens })
  const text = history?.[0].type === 'text' ? history[0].text : ''
  const tokenizer = await loadGptO200kTokenizer()
  expect(tokenizer.count(text)).toBeLessThanOrEqual(maxTokens)
  expect(text).toContain('GIANT_START_ANCHOR')
  expect(text).toContain('GIANT_END_CONCLUSION')
  expect(text).toContain('[Content truncated; middle omitted]')
})

it('calibrates trimming using authoritative remote token counts and falls back to local BPE when remote returns undefined', async () => {
  for (let i = 0; i < 8; i += 1) {
    save('user', [{ type: 'text', text: `Turn ${i}: ` + 'alpha beta gamma '.repeat(25) }])
    save('assistant', [{ type: 'text', text: `Reply ${i}: ` + 'delta epsilon zeta '.repeat(25) }])
  }
  const current = save('user', [{ type: 'text', text: 'Continue' }])
  const maxTokens = 450
  const tokenizer = await loadGptO200kTokenizer()

  const remoteCalls: string[] = []
  const calibrated = await readSessionHistory('session', current.id, undefined, false, {
    maxTokens,
    // Simulate a remote tokenizer that counts 1.6x higher than local o200k_base.
    remoteCountTokens: async (text) => {
      remoteCalls.push(text)
      return Math.ceil(tokenizer.count(text) * 1.6)
    }
  })
  const calibratedText = calibrated?.[0].type === 'text' ? calibrated[0].text : ''
  expect(remoteCalls.length).toBe(1)
  expect(Math.ceil(tokenizer.count(calibratedText) * 1.6)).toBeLessThanOrEqual(maxTokens)
  expect(calibratedText).toContain('Reply 7:')

  // When remote counting fails (returns undefined), local BPE fallback still keeps output within budget.
  const fallback = await readSessionHistory('session', current.id, undefined, false, {
    maxTokens,
    remoteCountTokens: async () => undefined
  })
  const fallbackText = fallback?.[0].type === 'text' ? fallback[0].text : ''
  expect(tokenizer.count(fallbackText)).toBeLessThanOrEqual(maxTokens)
  expect(fallbackText).toContain('Reply 7:')
})

it('caps handoff budget by target model context window and delta native headroom to protect KV cache', () => {
  const provider = {
    providerId: 'custom',
    name: 'Custom',
    defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
  } as unknown as Provider
  const smallModel = {
    id: 'custom::small-16k',
    providerId: 'custom',
    modelId: 'small-16k',
    name: 'Small 16K',
    contextWindow: 16_000
  } as unknown as Model

  // Full mode caps at 25% of a 16K window (4,000) after deducting fallback static overhead & work reserve.
  expect(
    resolveHandoffTokenBudget(false, {
      maxTokens: DEFAULT_HANDOFF_MAX_TOKENS,
      targetModel: { provider, model: smallModel }
    })
  ).toBe(4_000)

  // Delta mode with ample headroom caps at 50% of remaining delta headroom below work reserve.
  expect(
    resolveHandoffTokenBudget(true, {
      maxTokens: DEFAULT_HANDOFF_MAX_TOKENS,
      nativeUsage: { usedTokens: 6_000, contextWindow: 20_000 }
    })
  ).toBe(2_500)

  // Delta mode with tight headroom recommends rollover-fresh, but when a delta caller stays on the
  // existing thread (isDelta=true), resolveHandoffTokenBudget returns existingThreadBudget (512 floor)
  // rather than the larger freshBudget (5,000) so an unrolled-over thread is never overflowed.
  expect(
    resolveHandoffTokenBudget(true, {
      maxTokens: DEFAULT_HANDOFF_MAX_TOKENS,
      nativeUsage: { usedTokens: 14_500, contextWindow: 20_000 }
    })
  ).toBe(512)

  // Caller-provided resolvedBudgetTokens bypasses fallback budget computation verbatim.
  expect(
    resolveHandoffTokenBudget(true, {
      resolvedBudgetTokens: 3_210,
      nativeUsage: { usedTokens: 14_500, contextWindow: 20_000 }
    })
  ).toBe(3_210)
})

it('preserves the final answer conclusion instead of a preamble-only result when a multipart reply exceeds a tight delta budget', async () => {
  const anchor = save('assistant', [{ type: 'text', text: 'Prior native turn' }])
  save('user', [{ type: 'text', text: 'Investigate checkout failure' }])
  save('assistant', [
    { type: 'text', text: 'PREAMBLE_INTRO: Sure, let me inspect the checkout service and run tests.' },
    {
      type: 'dynamic-tool',
      toolCallId: 'tool-1',
      toolName: 'grep',
      state: 'output-available',
      input: { q: 'checkout' },
      output: 'src/checkout.ts:42'
    },
    {
      type: 'text',
      text:
        'FINAL_REPORT_HEAD: Analysis of checkout timeout.\n' +
        'Detailed trace line explaining retry backoff and database connection pool exhaustion.\n'.repeat(80) +
        '\nFINAL_REPORT_CONCLUSION: Increase pool max to 32 and add idempotency key.'
    }
  ])
  const back = save('user', [{ type: 'text', text: 'Apply the fix' }])

  const delta = await readSessionHistory('session', back.id, undefined, false, {
    afterMessageId: anchor.id,
    maxTokens: 512
  })
  const text = delta?.[0].type === 'text' ? delta[0].text : ''
  expect(text).toContain('FINAL_REPORT_CONCLUSION: Increase pool max to 32 and add idempotency key.')
  expect(text).toContain('[Content truncated; middle omitted]')
})

it('skips outbound remote counting when allowRemoteCount is false while keeping local window budgeting', async () => {
  for (let i = 0; i < 10; i += 1) {
    save('user', [{ type: 'text', text: `Offline check ${i}: ${'detail '.repeat(60)}` }])
  }
  const current = save('user', [{ type: 'text', text: '/goal' }])
  const provider = {
    id: 'anthropic-offline',
    endpointConfigs: { 'anthropic-messages': { baseUrl: 'https://api.anthropic.com' } },
    apiKeys: [{ id: 'k1', key: 'sk-ant', isEnabled: true }]
  } as unknown as Provider
  const model = {
    id: 'anthropic-offline::claude',
    providerId: 'anthropic-offline',
    modelId: 'claude',
    name: 'Claude',
    endpointTypes: ['anthropic-messages'],
    contextWindow: 16_000
  } as unknown as Model

  const fetchSpy = vi.spyOn(globalThis, 'fetch')
  try {
    const history = await readSessionHistory('session', current.id, undefined, false, {
      maxTokens: 400,
      targetModel: { provider, model },
      allowRemoteCount: false
    })
    expect(history?.[0].type).toBe('text')
    expect(fetchSpy).not.toHaveBeenCalled()
  } finally {
    fetchSpy.mockRestore()
  }
})

it('lazily skips hydrating middle deferred tool outputs in SQLite while hydrating retained tail outputs', async () => {
  const middleDeferredIds: string[] = []
  let tailDeferredId = ''
  for (let i = 0; i < 32; i += 1) {
    save('user', [{ type: 'text', text: `LongSessionUser_${i}_` + 'word '.repeat(40) }])
    const msg = save('assistant', [{ type: 'text', text: `LongSessionAssistant_${i}_` + 'reply '.repeat(40) }])
    messages.saveMessage({
      sessionId: 'session',
      message: {
        id: msg.id,
        role: 'assistant',
        status: 'success',
        data: {
          parts: [
            {
              type: 'dynamic-tool',
              toolCallId: `deferred-${i}`,
              toolName: 'read_file',
              state: 'output-available',
              input: { path: `file-${i}.ts` },
              output: {
                $deferredToolResult: {
                  topicId: 'agent-session:session',
                  messageId: msg.id,
                  toolCallId: `deferred-${i}`,
                  partId: `part-${i}`
                }
              }
            },
            { type: 'text', text: `LongSessionAssistant_${i}_` + 'reply '.repeat(40) }
          ]
        }
      }
    })
    dbh.db
      .insert(agentSessionToolOutputTable)
      .values({
        sessionId: 'session',
        messageId: msg.id,
        toolCallId: `deferred-${i}`,
        partId: `part-${i}`,
        output: `DEFERRED_TOOL_BODY_${i}_` + 'payload '.repeat(60)
      })
      .run()
    if (i >= 5 && i <= 15) middleDeferredIds.push(msg.id)
    if (i === 31) tailDeferredId = msg.id
  }
  const current = save('user', [{ type: 'text', text: 'Final question' }])

  const hydratedRowIds = new Set<string>()
  // Observe real SQLite hydration calls without replacing the real implementation.
  const origHydrate = agentSessionMessageTree.hydrateAgentSessionMessageRowsTx
  const hydrateSpy = vi
    .spyOn(agentSessionMessageTree, 'hydrateAgentSessionMessageRowsTx')
    .mockImplementation((db, rows) => {
      for (const row of rows) hydratedRowIds.add(row.id)
      return origHydrate(db, rows)
    })
  try {
    const history = await readSessionHistory('session', current.id, undefined, false, { maxTokens: 600 })
    const text = history?.[0].type === 'text' ? history[0].text : ''
    expect(text).toContain('Remember mango')
    expect(text).toContain('[Earlier turns omitted due to handoff context budget]')
    expect(text).toContain('LongSessionAssistant_31_')
    expect(text).toContain('DEFERRED_TOOL_BODY_31_')
    expect(hydratedRowIds.has(tailDeferredId)).toBe(true)
    for (const omittedId of middleDeferredIds) {
      expect(hydratedRowIds.has(omittedId)).toBe(false)
    }
  } finally {
    hydrateSpy.mockRestore()
  }
})

it('folds only turns strictly before a verified firstKeptMessageId compaction cut and preserves the unsummarized retained suffix', async () => {
  save('assistant', [{ type: 'text', text: 'Pre-cut summarized answer' }])
  const firstKeptUser = save('user', [
    { type: 'text', text: 'RETAINED_SUFFIX_USER: keep lock order in SettlementRepo' }
  ])
  save('assistant', [{ type: 'text', text: 'RETAINED_SUFFIX_ANSWER: verified lock order change.' }])
  messages.saveMessage({
    sessionId: 'session',
    message: {
      role: 'system',
      status: 'success',
      data: {
        parts: [
          {
            type: 'data-compaction-anchor',
            data: {
              phase: 'agent-session',
              status: 'done',
              trigger: 'manual',
              summary: 'COMPACTED_SUMMARY_V1: user chose mango and fixed payment retries.',
              firstKeptMessageId: firstKeptUser.id
            }
          }
        ]
      }
    }
  })
  save('user', [{ type: 'text', text: 'Post-compaction follow-up question' }])
  save('assistant', [{ type: 'text', text: 'Post-compaction follow-up answer' }])
  const current = save('user', [{ type: 'text', text: 'Next agent turn' }])

  const history = await readSessionHistory('session', current.id)
  const text = history?.[0].type === 'text' ? history[0].text : ''
  expect(text).toContain('[Compacted conversation summary]')
  expect(text).toContain('COMPACTED_SUMMARY_V1: user chose mango and fixed payment retries.')
  expect(text).toContain('RETAINED_SUFFIX_USER: keep lock order in SettlementRepo')
  expect(text).toContain('RETAINED_SUFFIX_ANSWER: verified lock order change.')
  expect(text).toContain('Post-compaction follow-up question')
  expect(text).toContain('Post-compaction follow-up answer')
  expect(text).not.toContain('Remember mango')
  expect(text).not.toContain('Pre-cut summarized answer')
})

it('falls back to bounded product history when a compaction anchor lacks a verified firstKeptMessageId boundary', async () => {
  save('assistant', [{ type: 'text', text: 'Recent unsummarized decision before compact' }])
  messages.saveMessage({
    sessionId: 'session',
    message: {
      role: 'system',
      status: 'success',
      data: {
        parts: [
          {
            type: 'data-compaction-anchor',
            data: {
              phase: 'agent-session',
              status: 'done',
              summary: 'UNBOUNDED_SUMMARY_WITHOUT_CUT: partial older prefix only.'
            }
          }
        ]
      }
    }
  })
  const current = save('user', [{ type: 'text', text: 'Continue on another agent' }])

  const history = await readSessionHistory('session', current.id)
  const text = history?.[0].type === 'text' ? history[0].text : ''
  expect(text).toContain('Remember mango')
  expect(text).toContain('Recent unsummarized decision before compact')
  expect(text).not.toContain('UNBOUNDED_SUMMARY_WITHOUT_CUT')
})

it('does not discard earlier history when a compaction anchor lacks a summary or is in-loop / non-done', async () => {
  save('assistant', [{ type: 'text', text: 'Essential earlier context' }])
  const anchorUser = save('user', [{ type: 'text', text: 'Keep me' }])
  save('assistant', [
    {
      type: 'data-compaction-anchor',
      data: { phase: 'agent-session', status: 'done', firstKeptMessageId: anchorUser.id }
    },
    {
      type: 'data-compaction-anchor',
      data: {
        phase: 'in-loop',
        status: 'done',
        summary: 'IN_LOOP_SHOULD_NOT_FOLD',
        firstKeptMessageId: anchorUser.id
      }
    },
    {
      type: 'data-compaction-anchor',
      data: {
        phase: 'agent-session',
        status: 'compacting',
        summary: 'PENDING_SHOULD_NOT_FOLD',
        firstKeptMessageId: anchorUser.id
      }
    },
    { type: 'text', text: 'Later answer' }
  ])
  const current = save('user', [{ type: 'text', text: 'Continue' }])

  const history = await readSessionHistory('session', current.id)
  const text = history?.[0].type === 'text' ? history[0].text : ''
  expect(text).toContain('Remember mango')
  expect(text).toContain('Essential earlier context')
  expect(text).toContain('Later answer')
  expect(text).not.toContain('IN_LOOP_SHOULD_NOT_FOLD')
  expect(text).not.toContain('PENDING_SHOULD_NOT_FOLD')
})

it('respects data-clear over prior compactions and folds delta slices that contain a verified compaction checkpoint', async () => {
  const anchor = save('assistant', [{ type: 'text', text: 'Native turn before switch' }])
  save('user', [{ type: 'text', text: 'Other agent early turn 1' }])
  save('assistant', [{ type: 'text', text: 'Other agent verbose work' }])
  const keptDeltaUser = save('user', [{ type: 'text', text: 'Other agent kept turn before compact' }])
  messages.saveMessage({
    sessionId: 'session',
    message: {
      role: 'system',
      status: 'success',
      data: {
        parts: [
          {
            type: 'data-compaction-anchor',
            data: {
              phase: 'agent-session',
              status: 'done',
              summary: 'DELTA_COMPACT_SUMMARY: other agent completed auth refactor.',
              firstKeptMessageId: keptDeltaUser.id
            }
          }
        ]
      }
    }
  })
  save('user', [{ type: 'text', text: 'Other agent post-compact check' }])
  const back = save('user', [{ type: 'text', text: 'Back to original agent' }])

  const delta = await readSessionHistory('session', back.id, undefined, false, { afterMessageId: anchor.id })
  const deltaText = delta?.[0].type === 'text' ? delta[0].text : ''
  expect(deltaText).toContain('DELTA_COMPACT_SUMMARY: other agent completed auth refactor.')
  expect(deltaText).toContain('Other agent kept turn before compact')
  expect(deltaText).toContain('Other agent post-compact check')
  expect(deltaText).not.toContain('Other agent verbose work')

  // A subsequent /clear invalidates earlier compaction checkpoints.
  messages.saveMessage({
    sessionId: 'session',
    message: { role: 'system', status: 'success', data: { parts: [{ type: 'data-clear', data: {} }] } }
  })
  save('user', [{ type: 'text', text: 'Brand new topic after clear' }])
  const afterClear = save('user', [{ type: 'text', text: 'Next turn' }])
  const postClear = await readSessionHistory('session', afterClear.id)
  const postClearText = postClear?.[0].type === 'text' ? postClear[0].text : ''
  expect(postClearText).toContain('Brand new topic after clear')
  expect(postClearText).not.toContain('DELTA_COMPACT_SUMMARY')
})

it('returns structured omissionManifest only when turns are trimmed, including across lazy hydration (AC3)', async () => {
  // Start a clean segment after beforeEach seed rows so saved[0] is the segment's first user message.
  messages.saveMessage({
    sessionId: 'session',
    message: { role: 'system', status: 'success', data: { parts: [{ type: 'data-clear', data: {} }] } }
  })
  const saved: Array<{ id: string }> = []
  saved.push(save('user', [{ type: 'text', text: 'Initial goal: migrate payment gateway.' }]))
  for (let i = 1; i <= 30; i += 1) {
    saved.push(
      save(i % 2 === 1 ? 'assistant' : 'user', [{ type: 'text', text: `Turn ${i}: ${`payload_${i} `.repeat(45)}` }])
    )
  }
  const current = save('user', [{ type: 'text', text: 'Final question' }])

  // Full budget: no turns omitted -> omissionManifest is undefined.
  const full = await readSessionHistoryWithManifest('session', current.id, undefined, false, {
    resolvedBudgetTokens: 200_000,
    allowRemoteCount: false
  })
  expect(full?.parts).toBeDefined()
  expect(full?.omissionManifest).toBeUndefined()

  // Tight budget across >24 turns (exercises lazy hydration + middle omission).
  const trimmed = await readSessionHistoryWithManifest('session', current.id, undefined, false, {
    resolvedBudgetTokens: 500,
    allowRemoteCount: false
  })
  expect(trimmed).toBeDefined()
  expect(trimmed!.parts[0].type).toBe('text')
  expect((trimmed!.parts[0] as { text: string }).text).toContain(
    '[Earlier turns omitted due to handoff context budget]'
  )
  expect(trimmed?.omissionManifest).toBeDefined()
  expect(trimmed!.omissionManifest!.omittedTurnCount).toBeGreaterThan(15)
  // First user message (saved[0]) is preserved as head, so omitted range starts at saved[1].
  expect(trimmed!.omissionManifest!.firstOmittedMessageId).toBe(saved[1].id)
  expect(trimmed!.omissionManifest!.omittedMessageIds[0]).toBe(saved[1].id)
  expect(trimmed!.omissionManifest!.omittedMessageIds.at(-1)).toBe(trimmed!.omissionManifest!.lastOmittedMessageId)
  // Newest turn (saved[30]) is preserved in tail, so it must not appear in omittedMessageIds.
  expect(trimmed!.omissionManifest!.omittedMessageIds).not.toContain(saved[30].id)
})

it('re-fits calibrated text + retained historical image tokens to stay within tokenBudget when remote count inflates text', async () => {
  messages.saveMessage({
    sessionId: 'session',
    message: { role: 'system', status: 'success', data: { parts: [{ type: 'data-clear', data: {} }] } }
  })
  // Build a 1000x750 PNG data URL (1,000 vision tokens) + ~1,500 local text tokens across turns.
  const pngHeader = new Uint8Array(24)
  pngHeader.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 0)
  const view = new DataView(pngHeader.buffer)
  view.setUint32(16, 1000, false)
  view.setUint32(20, 750, false)
  const smallPngDataUrl = `data:image/png;base64,${Buffer.from(pngHeader).toString('base64')}`

  save('user', [
    { type: 'text', text: 'Initial prompt with diagram' },
    { type: 'file', url: smallPngDataUrl, mediaType: 'image/png', filename: 'arch.png' }
  ])
  for (let i = 1; i <= 6; i += 1) {
    save('assistant', [{ type: 'text', text: `Detailed analysis step ${i}: ${'alpha beta gamma delta '.repeat(45)}` }])
  }
  const current = save('user', [{ type: 'text', text: 'Next step' }])

  const tokenizer = await loadGptO200kTokenizer()
  const budget = 3_000
  const result = await readSessionHistoryWithManifest('session', current.id, undefined, false, {
    resolvedBudgetTokens: budget,
    // Simulate remote count inflating text tokens by 1.8x so local text+image fits, but remote text+image exceeds 3,000.
    remoteCountTokens: async (text) => Math.ceil(tokenizer.count(text) * 1.8)
  })
  expect(result).toBeDefined()
  const resultText = result!.parts[0].type === 'text' ? result!.parts[0].text : ''
  const calibratedTotal = Math.ceil(tokenizer.count(resultText) * 1.8) + result!.retainedFileTokens
  expect(calibratedTotal).toBeLessThanOrEqual(budget)
})

it('preserves an independent standalone system compaction checkpoint after a handoffSuppressed inline /compact turn', async () => {
  save('assistant', [{ type: 'text', text: 'Pre-compaction Pi detail that should be folded' }])
  const keptTurn = save('user', [{ type: 'text', text: 'KEPT_PI_TURN_AFTER_CUT' }])
  save('assistant', [{ type: 'text', text: 'KEPT_PI_REPLY_AFTER_CUT' }])

  // Inline ACP delta `/compact` turn marked handoffSuppressed (no subsequent user turn yet).
  const suppressedUser = save('user', [{ type: 'text', text: '/compact focus' }])
  const suppressedReply = save('assistant', [{ type: 'text', text: 'ACP compacted' }])
  messages.markHandoffSuppressed('session', [suppressedUser.id, suppressedReply.id])

  // Independent standalone Pi `/compact` system checkpoint committed right after the suppressed turn.
  messages.saveMessage({
    sessionId: 'session',
    message: {
      role: 'system',
      status: 'success',
      data: {
        parts: [
          {
            type: 'data-compaction-anchor',
            data: {
              phase: 'agent-session',
              status: 'done',
              trigger: 'manual',
              summary: 'STANDALONE_PI_SUMMARY_PRESERVED',
              firstKeptMessageId: keptTurn.id
            }
          }
        ]
      }
    }
  })

  const current = save('user', [{ type: 'text', text: 'Fresh backend turn' }])
  const history = await readSessionHistory('session', current.id)
  const text = history?.[0].type === 'text' ? history[0].text : ''
  expect(text).toContain('[Compacted conversation summary]')
  expect(text).toContain('STANDALONE_PI_SUMMARY_PRESERVED')
  expect(text).toContain('KEPT_PI_TURN_AFTER_CUT')
  expect(text).not.toContain('Pre-compaction Pi detail that should be folded')
  expect(text).not.toContain('ACP compacted')
})
