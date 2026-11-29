import { mkdtemp, mkdir, writeFile, rm, readdir, readFile, realpath } from 'node:fs/promises'
import type * as fsPromises from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { zstdCompressSync } from 'node:zlib'

import { SessionManager } from '@earendil-works/pi-coding-agent'
import { setupTestDatabase } from '@test-helpers/db'
import { createTestSession, scriptedModel, textParts, finish, gatewayModel } from '@test-helpers/piGateway'
import Database from 'better-sqlite3'
import { eq, ne } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { snapshotTo } from '@data/db/restore/snapshot'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { appStateTable } from '@data/db/schemas/appState'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { readStoredAgentSessionPath, replaceAgentSessionMessagePartsTx } from '@data/services/agentSessionMessageTree'
import { agentSessionService } from '@data/services/AgentSessionService'
import { getImportedHistoryState } from '@data/services/importedSessionHistory'
import { ensureImportedSessionHistory } from '@main/ai/runtime/pi/importedSessionHistory'
import * as piSdk from '@main/ai/runtime/pi/piSdk'
import { BaseService } from '@main/core/lifecycle'

import { ConversationImportService } from '../ConversationImportService'

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof fsPromises>()
  return { ...fs, realpath: vi.fn(fs.realpath) }
})

describe('local history atomic import', () => {
  const dbh = setupTestDatabase()
  let root: string
  let service: ConversationImportService
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'cherry-history-db-'))
    await mkdir(path.join(root, 'source'))
    vi.mocked(application.getPath).mockImplementation((key, filename) => path.join(root, key, filename ?? ''))
    BaseService.resetInstances()
    service = new ConversationImportService()
    dbh.db
      .insert(agentTable)
      .values([
        { id: 'pi', type: 'pi', name: 'Same name', instructions: 'Keep these instructions', orderKey: 'a0' },
        { id: 'other', type: 'pi', name: 'Same name', instructions: 'Other instructions', orderKey: 'a1' },
        { id: 'claude', type: 'claude-code', name: 'Claude target', instructions: '', orderKey: 'a2' }
      ])
      .run()
  })
  afterEach(async () => {
    service.cancel('window')
    service.cancel('other-window')
    vi.restoreAllMocks()
    await rm(root, { recursive: true, force: true })
  })
  async function source(id = 'source', timestamps = ['2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'], cwd?: string) {
    const file = path.join(root, 'source', id + '.jsonl')
    await writeFile(
      file,
      timestamps
        .map((timestamp, index) =>
          JSON.stringify({
            type: index === 1 ? 'assistant' : 'user',
            uuid: id + index,
            parentUuid: index ? id + (index - 1) : null,
            sessionId: id,
            version: '2.1.284',
            timestamp,
            cwd,
            message: {
              content: 'Message ' + index,
              ...(index === 1 ? { model: 'history-model', stop_reason: 'end_turn' } : {})
            }
          })
        )
        .join('\n')
    )
    return file
  }
  async function preview(target = 'pi', owner = 'window') {
    const scan = await service.discover(owner, 'claude-code', path.join(root, 'source'))
    const result = await service.preview(
      owner,
      scan.scanId,
      target,
      scan.candidates.map((c) => ({ ref: c.ref }))
    )
    return { ...result, scan }
  }
  it('rejects conflicting Claude copies before importing any version', async () => {
    const file = await source()
    await writeFile(
      path.join(root, 'source', 'copy.jsonl'),
      (await readFile(file, 'utf8')).replace('Message 0', 'Conflicting request')
    )
    const prepared = await preview()
    expect(
      await service.commit(
        'window',
        prepared.previewId,
        prepared.items.map(({ ref }) => ref)
      )
    ).toEqual([expect.objectContaining({ status: 'failed', reason: 'preview_blocked' })])
    expect(counts()).toEqual([0, 0, 0, 0])
    expect(prepared.items[0].diagnostics).toContainEqual(
      expect.objectContaining({ code: 'identity_conflict', severity: 'error' })
    )
  })
  it('revalidates identical Claude copies but still skips identities already imported', async () => {
    const file = await source()
    const copy = path.join(root, 'source', 'copy.jsonl')
    const content = await readFile(file, 'utf8')
    await writeFile(copy, content)
    const prepared = await preview()
    expect(prepared.items).toHaveLength(1)
    expect(prepared.items[0].diagnostics).toEqual([])
    await writeFile(file, content.replace('Message 0', 'Changed after preview'))
    expect(
      await service.commit(
        'window',
        prepared.previewId,
        prepared.items.map(({ ref }) => ref)
      )
    ).toEqual([expect.objectContaining({ status: 'failed', reason: 'source_changed' })])
    expect(counts()).toEqual([0, 0, 0, 0])
    await writeFile(file, content)
    const fresh = await preview()
    const [imported] = await service.commit(
      'window',
      fresh.previewId,
      fresh.items.map(({ ref }) => ref)
    )
    expect(imported.status).toBe('imported')
    await writeFile(file, content.replace('Message 0', 'Conflicting later copy'))
    const existing = await preview('other')
    expect(existing.items[0].diagnostics).toEqual([])
    expect(
      await service.commit(
        'window',
        existing.previewId,
        existing.items.map(({ ref }) => ref)
      )
    ).toEqual([expect.objectContaining({ status: 'existing', sessionId: imported.sessionId })])
    expect(dbh.db.select().from(agentSessionTable).all()).toHaveLength(1)
  })
  function writeWorkBuddyIndex(sourceRoot: string, timestamp: number, withCloud = false) {
    const sourceDb = new Database(path.join(sourceRoot, 'workbuddy.db'))
    try {
      sourceDb.pragma('journal_mode = WAL')
      sourceDb.exec(
        'CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, custom_title TEXT, transport TEXT, deleted_at INTEGER, created_at INTEGER, updated_at INTEGER, last_activity_at INTEGER)'
      )
      const insert = sourceDb.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      insert.run('wb', root, 'WorkBuddy', '', 'local', null, timestamp, timestamp, timestamp)
      if (withCloud) insert.run('cloud', '', 'Cloud only', '', 'cloud', -1, timestamp, timestamp, timestamp)
    } finally {
      sourceDb.close()
    }
  }

  it.each([
    { marker: { status: 'incomplete' }, accepted: true },
    { marker: { providerData: { isPartialAborted: true } }, accepted: true },
    { marker: { status: 'incomplete', arguments: '{' }, accepted: false },
    { marker: {}, accepted: false }
  ])(
    'imports an unmatched WorkBuddy tool call only with an interruption marker: $marker',
    async ({ marker, accepted }) => {
      const source = path.join(root, 'source')
      const project = path.join(source, 'projects', 'project')
      await mkdir(project, { recursive: true })
      const timestamp = Date.UTC(2026, 0, 1)
      writeWorkBuddyIndex(source, timestamp)
      const user = {
        sessionId: 'wb',
        timestamp,
        id: 'user',
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Inspect' }]
      }
      const call = {
        sessionId: 'wb',
        timestamp: timestamp + 1,
        id: 'call',
        parentId: 'user',
        type: 'function_call',
        callId: 'tool-1',
        name: 'inspect',
        arguments: '{"file":"notes.md"}',
        ...marker
      }
      await writeFile(path.join(project, 'wb.jsonl'), [user, call].map((row) => JSON.stringify(row)).join('\n'))
      const scan = await service.discover('window', 'workbuddy', source)
      const { ref } = scan.candidates[0]
      const preview = await service.preview('window', scan.scanId, 'pi', [{ ref }])
      const [outcome] = await service.commit('window', preview.previewId, [ref])
      if (!accepted) {
        expect(preview.items[0].diagnostics).toContainEqual(
          expect.objectContaining({ code: 'unsupported_tool_history', severity: 'error' })
        )
        expect(outcome).toMatchObject({ status: 'failed', reason: 'preview_blocked' })
        expect(dbh.db.select().from(agentSessionTable).all()).toHaveLength(0)
        return
      }
      expect(outcome.status).toBe('imported')
      const stored = readStoredAgentSessionPath(dbh.db, outcome.sessionId!)
      expect(stored.at(-1)).toMatchObject({ role: 'system', status: 'paused' })
      expect(stored.at(-1)?.data.parts).toEqual([{ type: 'text', text: expect.stringContaining('tool-1') }])
    }
  )

  it('imports WorkBuddy backward intervals atomically and sends causal history to Pi', async () => {
    const sourceRoot = path.join(root, 'source')
    const project = path.join(sourceRoot, 'projects', 'project')
    await mkdir(project, { recursive: true })
    const timestamp = Date.UTC(2026, 0, 1)
    const rows: Record<string, unknown>[] = [
      {
        type: 'message',
        role: 'user',
        id: 'user',
        sessionId: 'wb',
        timestamp,
        content: [{ type: 'input_text', text: 'WB user' }]
      }
    ]
    const labels = ['WB user']
    for (const [index, delta] of [191, 8, 40, 90, 120].entries()) {
      const call = 'call-' + index
      const result = 'result-' + index
      rows.push({
        type: 'function_call',
        id: call,
        parentId: rows.at(-1)!.id,
        sessionId: 'wb',
        timestamp: timestamp + (index + 1) * 200,
        name: 'inspect',
        callId: call,
        arguments: JSON.stringify({ label: 'WB call ' + index })
      })
      rows.push({
        type: 'function_call_result',
        id: result,
        parentId: call,
        sessionId: 'wb',
        timestamp: timestamp + (index + 1) * 200 - delta,
        name: 'inspect',
        callId: call,
        status: 'completed',
        output: { type: 'text', text: 'WB result ' + index }
      })
      labels.push('WB call ' + index, 'WB result ' + index)
    }
    rows.push({
      type: 'message',
      role: 'assistant',
      id: 'answer',
      parentId: rows.at(-1)!.id,
      sessionId: 'wb',
      timestamp: timestamp + 500,
      status: 'completed',
      content: [{ type: 'output_text', text: 'WB answer' }],
      providerData: { model: 'actual-history-model', requestModelId: 'fast-model', requestModelName: 'Fast' }
    })
    labels.push('WB answer')
    await writeFile(path.join(project, 'wb.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n'))
    writeWorkBuddyIndex(sourceRoot, timestamp, true)
    const scan = await service.discover('window', 'workbuddy', sourceRoot)
    expect(await readdir(sourceRoot)).not.toContain('workbuddy.db-wal')
    expect(await readdir(sourceRoot)).not.toContain('workbuddy.db-shm')
    const prepared = await service.preview(
      'window',
      scan.scanId,
      'pi',
      scan.candidates.map(({ ref }) => ({ ref }))
    )
    const valid = prepared.items.find((item) => item.originalSessionId === 'wb')!
    expect(prepared.items.find((item) => item.originalSessionId === 'cloud')?.title).toBe('Cloud only')
    expect(valid.diagnostics).toEqual([])
    expect(valid.endedAt).toBe(new Date(timestamp + 1000).toISOString())
    const outcomes = await service.commit(
      'window',
      prepared.previewId,
      prepared.items.map(({ ref }) => ref)
    )
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(['failed', 'imported'])
    const created = outcomes.find((outcome) => outcome.status === 'imported')!
    expect(created.initialization).toBe('ready')
    const stored = agentSessionMessageService.listSessionMessages(created.sessionId!).items.reverse()
    expect(stored.map((row) => row.provenance)).toEqual(
      rows.map((_, sourceOrder) => ({ source: 'workbuddy', sourceOrder }))
    )
    expect(stored.map((row) => Date.parse(row.createdAt))).toEqual(rows.map((row) => row.timestamp))
    expect(stored.at(-1)?.messageSnapshot?.model).toEqual({
      id: 'actual-history-model',
      name: 'actual-history-model',
      provider: 'workbuddy'
    })
    const directory = path.join(root, 'feature.agents.pi.sessions')
    const manager = SessionManager.open(path.join(directory, (await readdir(directory))[0]), directory)
    const { model } = scriptedModel([[...textParts('response', 'Continued'), finish('stop')]])
    const { upstream: port, requests } = gatewayModel(model)
    const session = await createTestSession({
      port,
      sessionManager: manager,
      builtinTools: [],
      systemPrompt: 'Current agent rules'
    })
    await session.prompt('WB continue')
    const input = JSON.stringify(requests[0].messages)
    labels.push('WB continue')
    for (let i = 1; i < labels.length; i++) {
      expect(input.indexOf(labels[i - 1])).toBeGreaterThanOrEqual(0)
      expect(input.indexOf(labels[i - 1])).toBeLessThan(input.indexOf(labels[i]))
    }
    expect(requests[0].tools).not.toHaveProperty('inspect')
    expect(
      requests[0].messages.every(
        (message) => typeof message.content === 'string' || message.content.every((part) => part.type === 'text')
      )
    ).toBe(true)
    const again = await service.preview('window', scan.scanId, 'pi', [{ ref: valid.ref }])
    expect((await service.commit('window', again.previewId, [valid.ref]))[0].status).toBe('existing')
    const backup = path.join(root, 'workbuddy-backup.sqlite')
    snapshotTo(dbh.sqlite, backup)
    const restored = new Database(backup, { readonly: true })
    try {
      const history = restored
        .prepare(
          "SELECT s.value AS provenance, m.created_at FROM agent_session_message m JOIN app_state s ON s.key = 'conversation-import:message:' || m.session_id || ':' || m.id WHERE m.session_id = ? ORDER BY json_extract(s.value, '$.sourceOrder')"
        )
        .all(created.sessionId!) as { provenance: string; created_at: number }[]
      expect(history.map((row) => JSON.parse(row.provenance).sourceOrder)).toEqual(rows.map((_, index) => index))
      expect(history.map((row) => row.created_at)).toEqual(rows.map((row) => row.timestamp))
    } finally {
      restored.close()
    }
  })

  it('imports Codex threads independently and skips existing identities after index changes', async () => {
    const sourceRoot = path.join(root, 'source')
    for (const id of ['one', 'two'])
      await writeFile(
        path.join(sourceRoot, 'rollout-' + id + '.jsonl'),
        [
          { type: 'session_meta', payload: { id, session_id: 'root', cli_version: '0.114.0' } },
          {
            type: 'response_item',
            timestamp: '2026-01-01T00:00:00Z',
            payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: id }] }
          }
        ]
          .map((row) => JSON.stringify(row))
          .join('\n')
      )
    const scan = await service.discover('window', 'codex', sourceRoot)
    const before = counts()
    const prepared = await service.preview(
      'window',
      scan.scanId,
      'pi',
      scan.candidates.map((c) => ({ ref: c.ref }))
    )
    expect(counts()).toEqual(before)
    expect(prepared.items.every((item) => item.diagnostics.length === 0)).toBe(true)
    const outcomes = await service.commit(
      'window',
      prepared.previewId,
      prepared.items.map((item) => item.ref)
    )
    expect(outcomes.map((item) => item.status)).toEqual(['imported', 'imported'])
    expect(
      dbh.db
        .select()
        .from(agentSessionTable)
        .all()
        .map((row) => agentSessionService.getById(row.id).importMetadata?.originalSessionId)
        .sort()
    ).toEqual(['one', 'two'])
    const next = await service.discover('window', 'codex', sourceRoot)
    const preview = await service.preview(
      'window',
      next.scanId,
      'pi',
      next.candidates.map((c) => ({ ref: c.ref }))
    )
    await writeFile(path.join(sourceRoot, 'session_index.jsonl'), JSON.stringify({ id: 'one', thread_name: 'changed' }))
    expect(
      (
        await service.commit(
          'window',
          preview.previewId,
          preview.items.map((item) => item.ref)
        )
      ).every((item) => item.status === 'existing')
    ).toBe(true)
  })
  it('imports OpenCode from a read-only database snapshot and rechecks changed rows', async () => {
    const sourceRoot = path.join(root, 'source')
    const external = new Database(path.join(sourceRoot, 'opencode.db'))
    try {
      external.exec(
        'CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT, directory TEXT, version TEXT, revert TEXT, fork_session_id TEXT, fork_boundary TEXT); CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT);'
      )
      external
        .prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?, NULL, NULL, NULL)')
        .run('external', 'OpenCode import', '', '2.2.5')
      external
        .prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)')
        .run('message', 'external', 'user', 0, 1767225600000, JSON.stringify({ text: 'original' }))
      const scan = await service.discover('window', 'opencode', sourceRoot)
      const before = counts()
      const prepared = await service.preview(
        'window',
        scan.scanId,
        'pi',
        scan.candidates.map((c) => ({ ref: c.ref }))
      )
      expect(counts()).toEqual(before)
      external.prepare('UPDATE session_message SET data = ?').run(JSON.stringify({ text: 'changed' }))
      expect(
        (
          await service.commit(
            'window',
            prepared.previewId,
            prepared.items.map((item) => item.ref)
          )
        )[0].reason
      ).toBe('source_changed')
      expect(counts()).toEqual(before)
      const fresh = await service.discover('window', 'opencode', sourceRoot)
      const accepted = await service.preview(
        'window',
        fresh.scanId,
        'pi',
        fresh.candidates.map((c) => ({ ref: c.ref }))
      )
      const [outcome] = await service.commit(
        'window',
        accepted.previewId,
        accepted.items.map((item) => item.ref)
      )
      expect(outcome).toMatchObject({ status: 'imported', initialization: 'ready', agentId: 'pi' })
      const stored = readStoredAgentSessionPath(dbh.db, outcome.sessionId!)
      expect(stored[0].data.parts).toEqual([{ type: 'text', text: 'changed' }])
      expect(agentSessionMessageService.getSessionMessage(outcome.sessionId!, stored[0].id).provenance?.source).toBe(
        'opencode'
      )
    } finally {
      external.close()
    }
  })
  it('renders already imported Claude tool results without rewriting stored history', async () => {
    await source()
    const prepared = await preview()
    const [outcome] = await service.commit(
      'window',
      prepared.previewId,
      prepared.items.map((item) => item.ref)
    )
    const stored = dbh.db
      .select()
      .from(agentSessionMessageTable)
      .where(ne(agentSessionMessageTable.role, 'root'))
      .all()[0]
    const data = {
      parts: [
        {
          type: 'text' as const,
          text:
            '[Historical tool result: Read]\n' +
            JSON.stringify({ type: 'tool_result', content: 'line one\nline two', tool_use_id: 'call' })
        }
      ]
    }
    dbh.db
      .update(agentSessionMessageTable)
      .set({ role: 'system' })
      .where(eq(agentSessionMessageTable.id, stored.id))
      .run()
    replaceAgentSessionMessagePartsTx(dbh.db, {
      sessionId: stored.sessionId,
      messageId: stored.id,
      parts: data.parts,
      timestampMs: stored.updatedAt
    })
    const visible = agentSessionMessageService.getSessionMessage(outcome.sessionId!, stored.id)
    expect(visible.role).toBe('assistant')
    expect(visible.data.parts).toEqual([
      expect.objectContaining({
        type: 'dynamic-tool',
        state: 'output-available',
        output: 'line one\nline two'
      })
    ])
    expect(JSON.stringify(visible.data)).not.toContain('tool_use_id')
    expect(
      readStoredAgentSessionPath(dbh.db, stored.sessionId).find((row) => row.id === stored.id)?.data.parts
    ).toEqual(data.parts)
  })
  function counts() {
    return [agentSessionTable, agentSessionMessageTable, agentWorkspaceTable, appStateTable].map((table) =>
      table === agentSessionMessageTable
        ? dbh.db.select().from(agentSessionMessageTable).where(ne(agentSessionMessageTable.role, 'root')).all().length
        : dbh.db.select().from(table).all().length
    )
  }
  it('retries a partially written Codex rollout without reserving its thread ID or hiding the first prompt', async () => {
    const dir = path.join(root, 'source')
    const file = path.join(dir, 'rollout-partial.jsonl')
    const first = '[Historical environment]\ncwd: Can you explain what this field controls?'
    const message = (ordinal: number, text: string) =>
      JSON.stringify({
        ordinal,
        timestamp: '2026-01-02T00:00:00Z',
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] }
      })
    const last = message(2, 'Later question')
    const text = [
      JSON.stringify({
        ordinal: 0,
        type: 'session_meta',
        payload: { id: 'thread', cli_version: '0.114.0', history_mode: 'paginated' }
      }),
      message(1, first),
      last
    ].join('\n')
    await writeFile(file, text.split('\n', 1)[0])
    const scan = await service.discover('window', 'codex', dir)
    const [{ ref }] = scan.candidates
    await writeFile(file, text.slice(0, -2))
    const prepare = () => service.preview('window', scan.scanId, 'pi', [{ ref }])
    const partial = await prepare()
    expect(partial.items[0].diagnostics).toContainEqual(
      expect.objectContaining({ code: 'invalid_json', severity: 'error', line: 3 })
    )
    expect((await service.commit('window', partial.previewId, [ref]))[0].status).toBe('failed')
    expect(counts()).toEqual([0, 0, 0, 0])
    await writeFile(file, text)
    const repaired = await prepare()
    const [result] = await service.commit('window', repaired.previewId, [ref])
    expect(result.status).toBe('imported')
    expect(agentSessionService.getById(result.sessionId!).name).toBe(first.replace(/\s+/g, ' '))
    expect(
      agentSessionMessageService
        .listSessionMessages(result.sessionId!)
        .items.reverse()
        .map((m) => [m.role, m.data.parts?.[0]])
    ).toEqual([
      ['user', { type: 'text', text: first }],
      ['user', { type: 'text', text: 'Later question' }]
    ])
  })
  it('does not reserve a database fork before its independent history can be verified', async () => {
    const dir = path.join(root, 'source')
    const id = '10000000-0000-4000-8000-000000000001'
    const archive = path.join(dir, 'rollout-2026-01-01T00-00-00-' + id + '.jsonl.zst')
    const db = new Database(path.join(dir, 'thread_history_1.sqlite'))
    db.exec(
      'CREATE TABLE thread_items(thread_id TEXT, item_id TEXT, rollout_ordinal INTEGER, created_at_ms INTEGER, item_json TEXT)'
    )
    const insert = db.prepare('INSERT INTO thread_items VALUES (?,?,?,?,?)')
    const item = (text: string) => JSON.stringify({ type: 'userMessage', content: [{ type: 'text', text }] })
    const header = (ordinal: number, base?: object) =>
      zstdCompressSync(
        JSON.stringify({
          ordinal,
          type: 'session_meta',
          payload: { id, cli_version: '0.164.0-alpha.11.1', history_mode: 'paginated', history_base: base }
        }) + '\n'
      )
    try {
      insert.run(id, 'followup', 9, 1000, item('Local follow-up'))
      const run = async () => {
        const scan = await service.discover('win', 'codex', dir)
        const [{ ref }] = scan.candidates
        const preview = await service.preview('win', scan.scanId, 'pi', [{ ref }])
        return (await service.commit('win', preview.previewId, [ref]))[0]
      }
      expect(await run()).toMatchObject({ status: 'failed', reason: 'preview_blocked' })
      await writeFile(archive, header(5, { thread_id: 'parent', end_ordinal_exclusive: 5 }))
      expect(await run()).toMatchObject({ status: 'failed', reason: 'preview_blocked' })
      expect(counts()).toEqual([0, 0, 0, 0])
      insert.run(id, 'original', 1, 500, item('Original task'))
      await writeFile(archive, header(0))
      const saved = await run()
      expect(saved.status).toBe('imported')
      expect(
        agentSessionMessageService
          .listSessionMessages(saved.sessionId!, { limit: 5 })
          .items.reverse()
          .map((m) => m.data.parts?.[0])
      ).toEqual([
        { type: 'text', text: 'Original task' },
        { type: 'text', text: 'Local follow-up' }
      ])
      expect((await run()).status).toBe('existing')
    } finally {
      db.close()
    }
  })

  it('keeps preview read-only and imports historical times into the selected existing agent', async () => {
    await source()
    const before = dbh.db.select().from(agentTable).all()
    const p = await preview()
    expect(counts()).toEqual([0, 0, 0, 0])
    const result = await service.commit(
      'window',
      p.previewId,
      p.items.map((i) => i.ref)
    )
    expect(result).toEqual([expect.objectContaining({ status: 'imported', initialization: 'ready', agentId: 'pi' })])
    expect(dbh.db.select().from(agentTable).all()).toEqual(before)
    const session = dbh.db.select().from(agentSessionTable).get()!
    expect(session).toMatchObject({ agentId: 'pi', createdAt: 1767225600000, lastActivityAt: 1767225600000 })
    expect(dbh.db.select().from(agentWorkspaceTable).get()!.type).toBe('system')
    const newest = agentSessionMessageService.listSessionMessages(session.id, { limit: 1 })
    expect(newest.items[0].role).toBe('assistant')
    const older = agentSessionMessageService.listSessionMessages(session.id, { limit: 1, cursor: newest.nextCursor })
    expect(older.items[0].role).toBe('user')
    expect(older.items[0].createdAt).toBe('2026-01-01T00:00:00.000Z')
  })
  it('initializes actual Pi context including a final user message without a model', async () => {
    await source('tail', ['2026-01-01T00:00:00Z', '2026-01-01T00:00:01Z', '2026-01-01T00:00:02Z'])
    const p = await preview()
    const [result] = await service.commit('window', p.previewId, [p.items[0].ref])
    const state = getImportedHistoryState(dbh.db, result.sessionId!)!
    const directory = path.join(root, 'feature.agents.pi.sessions')
    const file = path.join(directory, (await readdir(directory))[0])
    const context = SessionManager.open(file, directory).buildSessionContext()
    expect(context.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user'])
    expect(JSON.stringify(context.messages)).toContain('Message 2')
    await ensureImportedSessionHistory(result.sessionId!)
    expect(SessionManager.open(file, directory).getEntries()).toHaveLength(3)
    expect(state.status).toBe('ready')
  })
  it('blocks continuation after crash recovery clears the imported resume token', async () => {
    await source()
    const p = await preview()
    const [created] = await service.commit('window', p.previewId, [p.items[0].ref])
    const sessionId = created.sessionId!
    const message = agentSessionMessageService.saveMessage({
      sessionId,
      runtimeResumeToken: getImportedHistoryState(dbh.db, sessionId)!.nativeSessionId,
      message: { role: 'assistant', status: 'pending', data: { parts: [] } }
    })
    agentSessionMessageService.resolveCrashOrphanedMessages([{ id: message.id, data: message.data }], [sessionId])
    expect(agentSessionMessageService.getLastRuntimeResumeToken(sessionId)).toBeNull()
    await expect(ensureImportedSessionHistory(sessionId)).rejects.toThrow('history_unrecoverable')
    expect(agentSessionMessageService.getLastRuntimeResumeToken(sessionId)).toBeNull()
    const messages = agentSessionMessageService.listSessionMessages(sessionId).items
    expect(messages).toHaveLength(3)
    application.get('DbService').withWriteTx((tx) => {
      for (const { id } of messages) agentSessionMessageService.deleteSessionMessageTx(tx, sessionId, id)
    })
    await expect(ensureImportedSessionHistory(sessionId)).resolves.toBeUndefined()
  })
  it('recovers a missing native file when only a model-switch handoff follows the import', async () => {
    await source()
    const p = await preview()
    const [created] = await service.commit('window', p.previewId, [p.items[0].ref])
    const sessionId = created.sessionId!
    agentSessionMessageService.saveMessage({
      sessionId,
      message: {
        role: 'system',
        status: 'success',
        data: {
          parts: [{ type: 'text', text: 'Continue with the next model' }],
          modelSwitchHandoff: { previousModel: 'pi::old', nextModel: 'pi::new', sourceHead: 'head' }
        }
      }
    })
    const directory = path.join(root, 'feature.agents.pi.sessions')
    const file = path.join(directory, (await readdir(directory))[0])
    await rm(file)
    await expect(ensureImportedSessionHistory(sessionId)).resolves.toBeUndefined()
    // The handoff stays in product history; the rebuilt native file holds only imported entries.
    expect(agentSessionMessageService.listSessionMessages(sessionId).items).toHaveLength(3)
    expect(SessionManager.open(file, directory).getEntries()).toHaveLength(2)
    // A real continuation row still blocks reconstruction once the native file is gone again.
    agentSessionMessageService.saveMessage({
      sessionId,
      runtimeResumeToken: getImportedHistoryState(dbh.db, sessionId)!.nativeSessionId,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Real follow-up' }] } }
    })
    await rm(file)
    await expect(ensureImportedSessionHistory(sessionId)).rejects.toThrow('history_unrecoverable')
  })
  it.each(['malformed', 'truncated', 'replaced'] as const)('rejects a %s imported native prefix', async (damage) => {
    await source()
    const p = await preview()
    const [created] = await service.commit('window', p.previewId, [p.items[0].ref])
    const directory = path.join(root, 'feature.agents.pi.sessions')
    const file = path.join(directory, (await readdir(directory))[0])
    const lines = (await readFile(file, 'utf8')).trimEnd().split('\n')
    if (damage === 'malformed') lines[lines.length - 1] = '{"type":"message",'
    else if (damage === 'truncated') lines.pop()
    else lines[lines.length - 1] = lines.at(-1)!.replace('Message 1', 'Incomplete replacement')
    const damaged = lines.join('\n') + '\n'
    await writeFile(file, damaged)
    await expect(ensureImportedSessionHistory(created.sessionId!)).rejects.toThrow('history_corrupt')
    expect(await readFile(file, 'utf8')).toBe(damaged)
    expect(agentSessionMessageService.listSessionMessages(created.sessionId!).items).toHaveLength(2)
  })
  it.each(['delete-first', 'delete-middle', 'update', 'legacy-delete-first'] as const)(
    'allows continuation after a legal %s of the imported display history',
    async (action) => {
      await source(
        'editable',
        [0, 1, 2, 3].map((second) => new Date(1767225600000 + second * 1000).toISOString())
      )
      const p = await preview()
      const [created] = await service.commit('window', p.previewId, [p.items[0].ref])
      const sessionId = created.sessionId!
      const directory = path.join(root, 'feature.agents.pi.sessions')
      const file = path.join(directory, (await readdir(directory))[0])
      const manager = SessionManager.open(file, directory)
      manager.appendMessage({ role: 'user', content: 'Continue the task', timestamp: Date.now() })
      agentSessionMessageService.saveMessage({
        sessionId,
        runtimeResumeToken: manager.getSessionId(),
        message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Continue the task' }] } }
      })
      const before = await readFile(file, 'utf8')
      if (action === 'legacy-delete-first') {
        dbh.sqlite
          .prepare("UPDATE app_state SET value = json_remove(value, '$.initialization.nativePrefix') WHERE key = ?")
          .run('conversation-import:session:' + sessionId)
        await ensureImportedSessionHistory(sessionId)
      }
      const messages = agentSessionMessageService.listSessionMessages(sessionId).items.reverse()
      if (action === 'update')
        agentSessionMessageService.updateSessionMessage(sessionId, messages[1].id, {
          data: { parts: [{ type: 'text', text: 'Edited display text' }] }
        })
      else agentSessionMessageService.deleteSessionMessage(sessionId, messages[action === 'delete-middle' ? 1 : 0].id)
      await expect(ensureImportedSessionHistory(sessionId)).resolves.toBeUndefined()
      expect(await readFile(file, 'utf8')).toBe(before)
      expect(SessionManager.open(file, directory).buildSessionContext().messages).toHaveLength(5)
      await writeFile(file, before.replace('Message 0', 'Damaged native history'))
      await expect(ensureImportedSessionHistory(sessionId)).rejects.toThrow('history_corrupt')
    }
  )
  it('accepts native continuation after the complete imported prefix', async () => {
    await source()
    const p = await preview()
    const [created] = await service.commit('window', p.previewId, [p.items[0].ref])
    const directory = path.join(root, 'feature.agents.pi.sessions')
    const file = path.join(directory, (await readdir(directory))[0])
    const manager = SessionManager.open(file, directory)
    manager.appendMessage({ role: 'user', content: 'Continue the task', timestamp: Date.now() })
    agentSessionMessageService.saveMessage({
      sessionId: created.sessionId!,
      runtimeResumeToken: manager.getSessionId(),
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Continue the task' }] } }
    })
    await ensureImportedSessionHistory(created.sessionId!)
    expect(SessionManager.open(file, directory).buildSessionContext().messages).toHaveLength(3)
  })
  it.each(['cancel', 'rescan'])('invalidates a discovery awaiting its root on %s', async (action) => {
    await source()
    const delayed = Promise.withResolvers<string>()
    vi.mocked(realpath).mockImplementationOnce(() => delayed.promise)
    const sourceRoot = path.join(root, 'source')
    const pending = service.discover('window', 'claude-code', sourceRoot)
    const rejected = expect(pending).rejects.toThrow()
    const next = action === 'rescan' ? await service.discover('window', 'claude-code', sourceRoot) : undefined
    if (!next) service.cancel('window')
    delayed.resolve(sourceRoot)
    await rejected
    if (next) {
      const current = await service.preview(
        'window',
        next.scanId,
        'pi',
        next.candidates.map(({ ref }) => ({ ref }))
      )
      expect(current.items[0].messageCount).toBe(2)
    } else {
      await expect(service.preview('window', 'cancelled', 'pi', [{ ref: 'cancelled' }])).rejects.toThrow(
        'preview_expired'
      )
    }
  })
  it('deduplicates across selected agents and preserves the original owner', async () => {
    await source()
    const first = await preview()
    const [created] = await service.commit('window', first.previewId, [first.items[0].ref])
    const next = await preview('other')
    expect(next.items[0].existing).toMatchObject({ sessionId: created.sessionId, agentId: 'pi' })
    expect(await service.commit('window', next.previewId, [next.items[0].ref])).toEqual([
      expect.objectContaining({ status: 'existing', sessionId: created.sessionId, agentId: 'pi' })
    ])
    expect(counts()).toEqual([1, 2, 1, 3])
  })
  it('skips archived identities, preserves them on restore, and allows reimport after permanent deletion', async () => {
    await source()
    const p = await preview()
    const [created] = await service.commit('window', p.previewId, [p.items[0].ref])
    const state = dbh.db.select().from(appStateTable).all()
    agentSessionService.delete(created.sessionId!)
    const next = await preview('other')
    expect(next.items[0].existing).toMatchObject({ sessionId: created.sessionId, inTrash: true })
    expect((await service.commit('window', next.previewId, [next.items[0].ref]))[0]).toMatchObject({
      status: 'existing',
      agentId: 'pi'
    })
    expect(dbh.db.select().from(appStateTable).all()).toEqual(state)
    expect(agentSessionService.restore(created.sessionId!).importMetadata).toEqual({
      source: 'claude-code',
      originalSessionId: 'source'
    })
    agentSessionService.delete(created.sessionId!)
    agentSessionService.delete(created.sessionId!, { permanent: true })
    expect(dbh.db.select().from(appStateTable).all()).toEqual([])
    const again = await preview('other')
    expect((await service.commit('window', again.previewId, [again.items[0].ref]))[0]).toMatchObject({
      status: 'imported',
      agentId: 'other'
    })
  })
  it('skips an existing stable identity when source content changes after preview', async () => {
    const file = await source()
    const p = await preview()
    const [created] = await service.commit('window', p.previewId, [p.items[0].ref])
    const next = await preview('other')
    await writeFile(file, 'changed source file')
    expect((await service.commit('window', next.previewId, [next.items[0].ref]))[0]).toMatchObject({
      status: 'existing',
      sessionId: created.sessionId
    })
    expect(counts()).toEqual([1, 2, 1, 3])
  })
  it('skips an already imported identity despite a newer source version with invalid times', async () => {
    await source()
    const p = await preview()
    const [created] = await service.commit('window', p.previewId, [p.items[0].ref])
    await source('source', ['2099-01-01T00:00:00Z'])
    const next = await preview('other')
    expect(next.items[0].diagnostics).toEqual([])
    expect((await service.commit('window', next.previewId, [next.items[0].ref]))[0]).toMatchObject({
      status: 'existing',
      sessionId: created.sessionId
    })
    expect(counts()).toEqual([1, 2, 1, 3])
  })
  it('requires a new preview when an existing import is deleted before commit', async () => {
    const file = await source()
    const first = await preview()
    const [created] = await service.commit('window', first.previewId, [first.items[0].ref])
    await writeFile(file, (await readFile(file, 'utf8')).replaceAll('2.1.284', '3.0.0'))
    const next = await preview()
    expect(next.items[0].existing?.sessionId).toBe(created.sessionId)
    expect(next.items[0].diagnostics).toEqual([])
    agentSessionService.delete(created.sessionId!)
    agentSessionService.delete(created.sessionId!, { permanent: true })
    expect((await service.commit('window', next.previewId, [next.items[0].ref]))[0]).toMatchObject({
      status: 'failed',
      reason: 'invalid_preview'
    })
    expect(counts()).toEqual([0, 0, 0, 0])
    const fresh = await preview()
    expect(fresh.items[0].diagnostics).toContainEqual(
      expect.objectContaining({ code: 'unsupported_version', severity: 'error' })
    )
    expect((await service.commit('window', fresh.previewId, [fresh.items[0].ref]))[0].status).toBe('failed')
    expect(counts()).toEqual([0, 0, 0, 0])
  })
  it('commits valid selections and retries blocked selections without losing or duplicating successes', async () => {
    await source('valid')
    await source('blocked', ['2099-01-01T00:00:00Z'])
    const p = await preview()
    const blocked = p.items.find((item) => item.diagnostics.some((d) => d.severity === 'error'))!
    const outcomes = await service.commit(
      'window',
      p.previewId,
      p.items.map((item) => item.ref)
    )
    expect(outcomes.map((item) => item.status).sort()).toEqual(['failed', 'imported'])
    expect(counts().slice(0, 2)).toEqual([1, 2])
    await source('blocked')
    const retry = await service.preview('window', p.scan.scanId, 'pi', [{ ref: blocked.ref }])
    expect((await service.commit('window', retry.previewId, [blocked.ref]))[0].status).toBe('imported')
    expect(counts().slice(0, 2)).toEqual([2, 4])
  })
  it('rolls back all rows for a failed session', async () => {
    await source()
    const p = await preview()
    vi.spyOn(agentSessionMessageService, 'importMessagesTx').mockImplementation(() => {
      throw new Error('write_failed')
    })
    const result = await service.commit('window', p.previewId, [p.items[0].ref])
    expect(result[0]).toMatchObject({ status: 'failed', reason: 'write_failed' })
    expect(counts()).toEqual([0, 0, 0, 0])
  })
  it('rejects source changes and foreign-window confirmation before writing', async () => {
    const file = await source()
    const p = await preview()
    await expect(service.commit('other-window', p.previewId, [p.items[0].ref])).rejects.toThrow('preview_expired')
    await writeFile(file, '{}')
    expect((await service.commit('window', p.previewId, [p.items[0].ref]))[0]).toMatchObject({
      status: 'failed',
      reason: 'source_changed'
    })
    expect(counts()).toEqual([0, 0, 0, 0])
  })
  it('rejects future timestamps in preview and clock rollback at commit', async () => {
    await source('future', ['2099-01-01T00:00:00Z'])
    const future = await preview()
    expect(future.items[0].diagnostics).toContainEqual(
      expect.objectContaining({ code: 'clock_skew', severity: 'error' })
    )
    await source('future')
    const p = await preview()
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2025-12-31T00:00:00Z'))
    expect((await service.commit('window', p.previewId, [p.items[0].ref]))[0]).toMatchObject({
      status: 'failed',
      reason: 'clock_skew'
    })
    expect(counts()).toEqual([0, 0, 0, 0])
  })
  it('commits valid DSH sessions independently, rechecks every copy and retries after repair', async () => {
    const sourceRoot = path.join(root, 'source')
    const bytes = (id: string, text: string, version = 4) =>
      Buffer.concat([
        zstdCompressSync(JSON.stringify({ type: 'session', version, id, cwd: root, createdAt: 100 }) + '\n'),
        zstdCompressSync(
          JSON.stringify({ type: 'user/message', time: 101, data: { id: 'prompt', content: text } }) + '\n'
        )
      ])
    const write = async (id: string, name: string, data: Buffer) => {
      const dir = path.join(sourceRoot, 'sessions', 'project', id)
      await mkdir(dir, { recursive: true })
      await writeFile(path.join(dir, name), data)
    }
    const name = 'session.v4.jsonl.zstd'
    const run = { index: 0, dt: [3], texts: ['Part', 'ial'] }
    const step = { turn: 1, step: 1 }
    const packed = { type: 'text-chunks', time0: 110, seq0: 1, data: { ...step, ...run } }
    const stream = [{ type: 'text-chunks', time0: 110, ...run }]
    const migrated = { type: 'assistant/attempt', time: 113, data: { ...step, stream } }
    const copy = (version: number, text: string) =>
      Buffer.concat([
        bytes('copy', text, version),
        zstdCompressSync(JSON.stringify(version === 0 ? packed : migrated) + '\n')
      ])
    await write('valid', name, bytes('valid', 'Good'))
    await write('repair', name, bytes('repair', 'Repair me').subarray(0, -1))
    await write('copy', name, copy(4, 'Original'))
    await write('copy', 'session.jsonl.zstd', copy(0, 'Original'))
    dbh.db.update(agentTable).set({ type: 'pi-durable' }).where(eq(agentTable.id, 'other')).run()
    const scan = await service.discover('window', 'dsh', sourceRoot)
    const refs = scan.candidates.map(({ ref }) => ({ ref }))
    const prepare = () => service.preview('window', scan.scanId, 'other', refs)
    const commit = async (p: Awaited<ReturnType<typeof prepare>>) => {
      const outcomes = await service.commit(
        'window',
        p.previewId,
        refs.map((s) => s.ref)
      )
      return Object.fromEntries(p.items.map((item, i) => [path.basename(path.dirname(item.sourcePath)), outcomes[i]]))
    }
    const preview = await prepare()
    await write('copy', 'session.jsonl.zstd', copy(0, 'Changed'))
    const first = await commit(preview)
    expect(first.valid).toMatchObject({ status: 'imported', initialization: 'ready' })
    expect(first.copy).toMatchObject({ status: 'failed', reason: 'source_changed' })
    expect(first.repair.status).toBe('failed')
    await write('repair', name, bytes('repair', 'Repaired'))
    await write('copy', 'session.jsonl.zstd', copy(0, 'Original'))
    const again = await commit(await prepare())
    expect(again.valid).toMatchObject({ status: 'existing', sessionId: first.valid.sessionId })
    expect([again.copy.status, again.repair.status]).toEqual(['imported', 'imported'])
    expect(dbh.db.select().from(agentSessionTable).all()).toHaveLength(3)
  })
  it('imports durable history without allocating a legacy Pi resume token', async () => {
    dbh.db.update(agentTable).set({ type: 'pi-durable' }).where(eq(agentTable.id, 'other')).run()
    await source('durable', ['2026-01-02T00:00:00Z', '2026-01-01T00:00:00Z'])
    const p = await preview('other')
    const [result] = await service.commit('window', p.previewId, [p.items[0].ref])
    expect(result).toMatchObject({ agentId: 'other', status: 'imported', initialization: 'ready' })
    const newest = agentSessionMessageService.listSessionMessages(result.sessionId!, { limit: 1 })
    const older = agentSessionMessageService.listSessionMessages(result.sessionId!, {
      limit: 1,
      cursor: newest.nextCursor
    })
    expect([newest.items[0].role, older.items[0].role]).toEqual(['assistant', 'user'])
    expect(newest.items[0].createdAt < older.items[0].createdAt).toBe(true)
    expect(getImportedHistoryState(dbh.db, result.sessionId!)).toBeFalsy()
    expect(agentSessionMessageService.getLastRuntimeResumeToken(result.sessionId!)).toBeFalsy()
  })
  it('does not let a target change create an orphan workspace', async () => {
    await source()
    const p = await preview()
    dbh.db.update(agentTable).set({ type: 'claude-code' }).where(eq(agentTable.id, 'pi')).run()
    expect((await service.commit('window', p.previewId, [p.items[0].ref]))[0]).toMatchObject({
      status: 'failed',
      reason: 'target_changed'
    })
    expect(counts()).toEqual([0, 0, 0, 0])
    await expect(preview('claude')).rejects.toThrow('target_changed')
  })
  it('requires explicit mapping for an unavailable directory', async () => {
    await source('mapped', undefined, path.join(root, 'missing'))
    const p = await preview()
    expect(p.items[0].diagnostics).toContainEqual(
      expect.objectContaining({ code: 'directory_required', severity: 'error' })
    )
    const mapped = await service.preview('window', p.scan.scanId, 'pi', [{ ref: p.items[0].ref, directory: root }])
    expect(mapped.items[0].diagnostics).toEqual([])
    const [created] = await service.commit('window', mapped.previewId, [mapped.items[0].ref])
    expect(created.status).toBe('imported')
    expect(dbh.db.select().from(agentWorkspaceTable).get()!.path).toBe(
      await import('node:fs/promises').then((fs) => fs.realpath(root))
    )
  })
  it('sends imported history before a new prompt through the actual Pi gateway', async () => {
    const file = await source()
    const records = (await readFile(file, 'utf8')).split('\n').map((line) => JSON.parse(line))
    records[1].message.content = [
      { type: 'text', text: 'Message 1' },
      { type: 'tool_use', id: 'past-call', name: 'historical_probe', input: {} }
    ]
    await writeFile(file, records.map((record) => JSON.stringify(record)).join('\n'))
    const p = await preview()
    const [created] = await service.commit('window', p.previewId, [p.items[0].ref])
    const directory = path.join(root, 'feature.agents.pi.sessions')
    const manager = SessionManager.open(path.join(directory, (await readdir(directory))[0]), directory)
    const { model } = scriptedModel([[...textParts('response', 'Continued'), finish('stop')]])
    const { upstream: port, requests } = gatewayModel(model)
    const session = await createTestSession({
      port,
      sessionManager: manager,
      builtinTools: [],
      systemPrompt: dbh.db.select().from(agentTable).where(eq(agentTable.id, 'pi')).get()!.instructions
    })
    await session.prompt('Continue this task')
    expect(requests).toHaveLength(1)
    expect(requests[0].system).toContain('Keep these instructions')
    const input = JSON.stringify(requests[0].messages)
    expect(input.indexOf('Message 0')).toBeLessThan(input.indexOf('Message 1'))
    expect(input.indexOf('Message 1')).toBeLessThan(input.indexOf('Continue this task'))
    expect(input).toContain('historical_probe')
    expect(requests[0].tools).not.toHaveProperty('historical_probe')
    expect(
      requests[0].messages.every(
        (message) => typeof message.content === 'string' || message.content.every((part) => part.type === 'text')
      )
    ).toBe(true)
    expect(created.initialization).toBe('ready')
  })
  it('stops after a committed session when cancellation arrives', async () => {
    await source('one')
    await source('two')
    const p = await preview()
    const notify = agentSessionService.notifyReadModelChange.bind(agentSessionService)
    vi.spyOn(agentSessionService, 'notifyReadModelChange').mockImplementation((...args) => {
      notify(...args)
      service.cancel('window')
    })
    const results = await service.commit(
      'window',
      p.previewId,
      p.items.map((item) => item.ref)
    )
    expect(results.map((result) => result.status)).toEqual(['imported', 'unprocessed'])
    expect(counts()).toEqual([1, 2, 1, 3])
  })
  it('rejects expired previews and keeps initialization failures readable and retryable', async () => {
    await source()
    const p = await preview()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(p.expiresAt + 1)
    await expect(service.commit('window', p.previewId, [p.items[0].ref])).rejects.toThrow('preview_expired')
    expect(counts()).toEqual([0, 0, 0, 0])
    clock.mockRestore()
    const fresh = await preview()
    vi.spyOn(piSdk, 'loadPiSdk').mockRejectedValueOnce(new Error('disk_unavailable'))
    const [created] = await service.commit('window', fresh.previewId, [fresh.items[0].ref])
    expect(created).toMatchObject({ status: 'imported', initialization: 'failed' })
    expect(agentSessionMessageService.listSessionMessages(created.sessionId!).items).toHaveLength(2)
    await ensureImportedSessionHistory(created.sessionId!)
    await ensureImportedSessionHistory(created.sessionId!)
    expect(getImportedHistoryState(dbh.db, created.sessionId!)!.status).toBe('ready')
    expect(counts()).toEqual([1, 2, 1, 3])
  })
  it('retries initialization from remaining messages after deletion', async () => {
    await source()
    const p = await preview()
    vi.spyOn(piSdk, 'loadPiSdk').mockRejectedValueOnce(new Error('disk_unavailable'))
    const [created] = await service.commit('window', p.previewId, [p.items[0].ref])
    const message = agentSessionMessageService.listSessionMessages(created.sessionId!).items[0]
    application
      .get('DbService')
      .withWriteTx((tx) => agentSessionMessageService.deleteSessionMessageTx(tx, created.sessionId!, message.id))
    await ensureImportedSessionHistory(created.sessionId!)
    const directory = path.join(root, 'feature.agents.pi.sessions')
    const context = SessionManager.open(
      path.join(directory, (await readdir(directory))[0]),
      directory
    ).buildSessionContext()
    expect(JSON.stringify(context.messages)).toContain('Message 0')
    expect(JSON.stringify(context.messages)).not.toContain('Message 1')
    expect(getImportedHistoryState(dbh.db, created.sessionId!)!.messageCount).toBe(1)
    expect(counts()).toEqual([1, 1, 1, 2])
  })
  it('rolls back metadata, messages and workspace when a message-state insert fails', async () => {
    await source()
    const p = await preview()
    dbh.sqlite.exec(
      "CREATE TRIGGER fail_import_state BEFORE INSERT ON app_state WHEN NEW.key LIKE 'conversation-import:message:%' BEGIN SELECT RAISE(ABORT, 'state_write_failed'); END"
    )
    try {
      expect((await service.commit('window', p.previewId, [p.items[0].ref]))[0].status).toBe('failed')
      expect(counts()).toEqual([0, 0, 0, 0])
    } finally {
      dbh.sqlite.exec('DROP TRIGGER fail_import_state')
    }
  })
  it('preserves source files and reuses a mapped workspace across separate conversations', async () => {
    const file = await source('one', undefined, root)
    await source('two', undefined, root)
    const before = await import('node:fs/promises').then((fs) => fs.readFile(file))
    const p = await preview()
    const results = await service.commit(
      'window',
      p.previewId,
      p.items.map((item) => item.ref)
    )
    expect(results.map((result) => result.status)).toEqual(['imported', 'imported'])
    expect(dbh.db.select().from(agentWorkspaceTable).all()).toHaveLength(1)
    expect(await import('node:fs/promises').then((fs) => fs.readFile(file))).toEqual(before)
  })
  it('serializes two windows importing the same source identity', async () => {
    await source()
    const a = await preview('pi', 'window')
    const b = await preview('other', 'other-window')
    const results = await Promise.all([
      service.commit('window', a.previewId, [a.items[0].ref]),
      service.commit('other-window', b.previewId, [b.items[0].ref])
    ])
    expect(
      results
        .flat()
        .map((result) => result.status)
        .sort()
    ).toEqual(['existing', 'imported'])
    expect(counts()).toEqual([1, 2, 1, 3])
  })
  it('rebuilds a missing pristine native file but blocks loss after continuation', async () => {
    await source()
    const p = await preview()
    const [created] = await service.commit('window', p.previewId, [p.items[0].ref])
    const directory = path.join(root, 'feature.agents.pi.sessions')
    const file = path.join(directory, (await readdir(directory))[0])
    await rm(file)
    await ensureImportedSessionHistory(created.sessionId!)
    expect(SessionManager.open(file, directory).buildSessionContext().messages).toHaveLength(2)
    agentSessionMessageService.saveMessage({
      sessionId: created.sessionId!,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'A later question' }] } }
    })
    await rm(file)
    await expect(ensureImportedSessionHistory(created.sessionId!)).rejects.toThrow('history_unrecoverable')
  })

  it('stores imports without changing the existing database schema', async () => {
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'old-workspace', name: 'Old', path: root, type: 'user', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: 'old-session', agentId: 'pi', name: 'Old task', workspaceId: 'old-workspace', orderKey: 'a0' })
      .run()
    agentSessionMessageService.saveMessage({
      sessionId: 'old-session',
      message: {
        role: 'user',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'Existing history' }] }
      }
    })
    const before = dbh.sqlite.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY name').all()
    await source()
    const p = await preview()
    await service.commit('window', p.previewId, [p.items[0].ref])
    expect(dbh.sqlite.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY name').all()).toEqual(before)
    expect(agentSessionService.getById('old-session').importMetadata).toBeUndefined()
    expect(agentSessionMessageService.listSessionMessages('old-session').items[0].data.parts).toEqual([
      { type: 'text', text: 'Existing history' }
    ])
  })
  it('retains import identity, ownership and initialization state in a database backup', async () => {
    await source()
    const p = await preview()
    const [created] = await service.commit('window', p.previewId, [p.items[0].ref])
    const file = path.join(root, 'backup.sqlite')
    snapshotTo(dbh.sqlite, file)
    const restored = new Database(file, { readonly: true, fileMustExist: true })
    try {
      const row = restored
        .prepare('SELECT agent_id, workspace_id FROM agent_session WHERE id = ?')
        .get(created.sessionId!) as { agent_id: string; workspace_id: string }
      expect(row.agent_id).toBe('pi')
      const state = restored
        .prepare('SELECT value FROM app_state WHERE key = ?')
        .get('conversation-import:session:' + created.sessionId) as { value: string }
      expect(JSON.parse(state.value)).toMatchObject({
        metadata: { source: 'claude-code', originalSessionId: 'source' },
        initialization: { status: 'ready' }
      })
      expect(
        restored
          .prepare('SELECT count(*) AS count FROM app_state WHERE key >= ? AND key < ?')
          .get('conversation-import:message:', 'conversation-import:message;')
      ).toEqual({ count: 2 })
      expect(
        restored.prepare('SELECT count(*) AS count FROM agent_workspace WHERE id = ?').get(row.workspace_id)
      ).toEqual({ count: 1 })
      expect(
        restored
          .prepare('SELECT count(*) AS count FROM app_state WHERE key = ?')
          .get('conversation-import:session:' + created.sessionId)
      ).toEqual({ count: 1 })
    } finally {
      restored.close()
    }
  })
  it('counts filtered sessions separately and revalidates stale selections without writes', async () => {
    const setup = (id: string) =>
      JSON.stringify({
        type: 'user',
        uuid: id,
        parentUuid: null,
        sessionId: id,
        version: '2.1.284',
        timestamp: '2026-01-01T00:00:00Z',
        isMeta: true,
        message: { content: 'generated setup' }
      })
    const excluded = path.join(root, 'source', 'setup.jsonl')
    await writeFile(excluded, setup('setup'))
    const changing = await source('changing')
    await source('valid')
    const scan = await service.discover('window', 'claude-code', path.join(root, 'source'))
    expect(scan.candidates).toHaveLength(2)
    expect(scan.filtered).toEqual({ claude_no_user_task: 1, codex_guardian_review: 0, dsh_settings_only: 0 })
    const before = counts()
    await writeFile(changing, setup('changing'))
    const prepared = await service.preview(
      'window',
      scan.scanId,
      'pi',
      scan.candidates.map((c) => ({ ref: c.ref }))
    )
    expect(counts()).toEqual(before)
    const outcomes = await service.commit(
      'window',
      prepared.previewId,
      prepared.items.map((i) => i.ref)
    )
    expect(outcomes.map((o) => o.status).sort()).toEqual(['filtered', 'imported'])
    expect(outcomes.find((o) => o.status === 'filtered')).toEqual(
      expect.objectContaining({ reason: 'claude_no_user_task' })
    )
    expect(
      dbh.db
        .select()
        .from(agentSessionTable)
        .all()
        .map((s) => agentSessionService.getById(s.id).importMetadata?.originalSessionId)
    ).toEqual(['valid'])
  })
  it('keeps the source fingerprint guard when a prepared session becomes setup-only', async () => {
    const file = await source()
    const prepared = await preview()
    const before = counts()
    await writeFile(
      file,
      JSON.stringify({
        type: 'user',
        uuid: 'setup',
        parentUuid: null,
        sessionId: 'source',
        version: '2.1.284',
        isMeta: true,
        message: { content: 'setup' }
      })
    )
    expect(
      await service.commit(
        'window',
        prepared.previewId,
        prepared.items.map((i) => i.ref)
      )
    ).toEqual([expect.objectContaining({ status: 'failed', reason: 'source_changed' })])
    expect(counts()).toEqual(before)
  })
})
