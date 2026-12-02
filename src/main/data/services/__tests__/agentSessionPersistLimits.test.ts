import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessagePartTable, agentSessionToolOutputTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import {
  capAgentMessagePartsForPersist,
  capToolOutputSerializedForPersist,
  enforceAgentMessagePersistBudget,
  MAX_PERSISTED_MESSAGE_BYTES,
  MAX_PERSISTED_TEXT_PART_BYTES,
  MAX_PERSISTED_TOOL_OUTPUT_BYTES,
  truncateTextForPersist,
  utf8ByteLength
} from '@data/services/agentSessionPersistLimits'

const { notifyDataApiDataChangeMock } = vi.hoisted(() => ({
  notifyDataApiDataChangeMock: vi.fn()
}))

vi.mock('@data/dataApiDataChange', () => ({
  notifyDataApiDataChange: notifyDataApiDataChangeMock
}))

describe('agentSessionPersistLimits', () => {
  it('truncates oversized text while keeping head/tail context', () => {
    const text = `head-${'a'.repeat(MAX_PERSISTED_TEXT_PART_BYTES)}-tail`
    const truncated = truncateTextForPersist(text, MAX_PERSISTED_TEXT_PART_BYTES)
    expect(utf8ByteLength(truncated)).toBeLessThanOrEqual(MAX_PERSISTED_TEXT_PART_BYTES)
    expect(truncated).toContain('truncated for storage')
    expect(truncated.startsWith('head-aaaa')).toBe(true)
    expect(truncated.endsWith('tail')).toBe(true)
  })

  it('caps tool-output serialized values to the per-result budget', () => {
    const serialized = JSON.stringify({ content: 'x'.repeat(2 * MAX_PERSISTED_TOOL_OUTPUT_BYTES) })
    const capped = capToolOutputSerializedForPersist(serialized)
    expect(utf8ByteLength(capped)).toBeLessThanOrEqual(MAX_PERSISTED_TOOL_OUTPUT_BYTES)
    expect(JSON.parse(capped)).toMatchObject({ _cherryTruncated: 'tool-output' })
  })

  it('caps oversized text/reasoning parts in place', () => {
    const parts = capAgentMessagePartsForPersist([
      { type: 'text', text: 'y'.repeat(MAX_PERSISTED_TEXT_PART_BYTES + 1024) },
      { type: 'text', text: 'small' }
    ])
    expect(utf8ByteLength((parts[0] as { text: string }).text)).toBeLessThanOrEqual(MAX_PERSISTED_TEXT_PART_BYTES)
    expect(parts[1]).toEqual({ type: 'text', text: 'small' })
  })

  it('enforces the per-message total budget across parts and sidecar values', () => {
    const parts = [
      { type: 'text' as const, text: 'z'.repeat(MAX_PERSISTED_TEXT_PART_BYTES) },
      { type: 'text' as const, text: 'w'.repeat(MAX_PERSISTED_TEXT_PART_BYTES) }
    ]
    const offloaded = Array.from({ length: 6 }, (_, index) => ({
      toolCallId: `call-${index}`,
      serialized: JSON.stringify({ content: 'q'.repeat(MAX_PERSISTED_TOOL_OUTPUT_BYTES) })
    }))
    const budgeted = enforceAgentMessagePersistBudget(parts, offloaded)
    const total =
      budgeted.parts.reduce((sum, part) => sum + utf8ByteLength(JSON.stringify(part)), 0) +
      budgeted.offloaded.reduce((sum, item) => sum + utf8ByteLength(item.serialized), 0)
    expect(total).toBeLessThanOrEqual(MAX_PERSISTED_MESSAGE_BYTES)
    // Structure preserved: same part count/order and toolCallIds.
    expect(budgeted.parts).toHaveLength(2)
    expect(budgeted.offloaded.map((item) => item.toolCallId)).toEqual(offloaded.map((item) => item.toolCallId))
  })

  it('budgets twenty large text parts within the 5 MiB cap without over-truncating', () => {
    const parts = Array.from({ length: 20 }, (_, index) => ({
      type: 'text' as const,
      text: `part-${index}-` + 'x'.repeat(MAX_PERSISTED_TEXT_PART_BYTES)
    }))
    const budgeted = enforceAgentMessagePersistBudget(parts, [])
    const total = budgeted.parts.reduce((sum, part) => sum + utf8ByteLength(JSON.stringify(part)), 0)
    expect(total).toBeLessThanOrEqual(MAX_PERSISTED_MESSAGE_BYTES)
    // All parts retained (fallback dropping is a last resort for pathological sizes).
    expect(budgeted.parts).toHaveLength(20)
  })

  it('caps oversized typed tool inputs the same as dynamic-tool', () => {
    const bigInput = { path: 'large.pdf', content: 'i'.repeat(600 * 1024) }
    const parts = capAgentMessagePartsForPersist([
      {
        type: 'tool-read',
        toolCallId: 'call-typed',
        state: 'output-available',
        input: bigInput,
        output: 'ok'
      } as never,
      {
        type: 'dynamic-tool',
        toolCallId: 'call-dynamic',
        state: 'output-available',
        input: bigInput,
        output: 'ok'
      } as never
    ])
    for (const part of parts) {
      const input = (part as unknown as { input: unknown }).input
      expect(utf8ByteLength(JSON.stringify(input))).toBeLessThanOrEqual(512 * 1024 + 2048)
    }
  })

  it('bounds content-bearing data parts that exceed the message budget alone', () => {
    const parts = capAgentMessagePartsForPersist([
      {
        type: 'data-acp-content',
        data: { content: 'd'.repeat(6 * 1024 * 1024), reasoning: false }
      } as never
    ])
    expect(utf8ByteLength(JSON.stringify(parts[0]))).toBeLessThanOrEqual(MAX_PERSISTED_MESSAGE_BYTES)
    const budgeted = enforceAgentMessagePersistBudget(parts, [])
    const total = budgeted.parts.reduce((sum, part) => sum + utf8ByteLength(JSON.stringify(part)), 0)
    expect(total).toBeLessThanOrEqual(MAX_PERSISTED_MESSAGE_BYTES)
  })

  it('preserves a valid archived wrapper when capping oversized tool outputs', () => {
    const serialized = JSON.stringify({
      output: { content: 'o'.repeat(2 * MAX_PERSISTED_TOOL_OUTPUT_BYTES) },
      resultProviderMetadata: { foo: { bar: 'baz' } }
    })
    const capped = capToolOutputSerializedForPersist(serialized)
    expect(utf8ByteLength(capped)).toBeLessThanOrEqual(MAX_PERSISTED_TOOL_OUTPUT_BYTES)
    const parsed = JSON.parse(capped) as Record<string, unknown>
    // Either a valid archived wrapper (output + metadata) or the generic
    // truncation envelope (handled by both readers) — never an invalid shape
    // that throws on hydration.
    const isArchived = 'output' in parsed && 'resultProviderMetadata' in parsed
    const isEnvelope = '_cherryTruncated' in parsed
    expect(isArchived || isEnvelope).toBe(true)
  })
})

describe('agentSession task-ownership migration guard (#24453)', () => {
  const dbh = setupTestDatabase()

  it('stays a no-op at tip and when a later migration hides a missing 0035 row', async () => {
    const { repairAgentSessionTaskOwnership } = await import('@data/db/repairAgentSessionTaskOwnership')
    // Latest schema has task_id and no task_schedule_id — the state that made
    // 0035 replay fail with `no such column: agent_session_task_schedule_id`.
    const before = dbh.sqlite.prepare('PRAGMA table_info(agent_session)').all() as { name: string }[]
    expect(before.map((column) => column.name)).toContain('task_id')

    // At tip 0035 is already recorded, so the repair must stay a no-op —
    // otherwise every boot would leave a stray `task_schedule_id` column.
    repairAgentSessionTaskOwnership(dbh.db)
    expect(
      (dbh.sqlite.prepare('PRAGMA table_info(agent_session)').all() as { name: string }[]).map((column) => column.name)
    ).not.toContain('task_schedule_id')

    // Simulate the watermark gap: 0035 row absent but a later row present.
    // Drizzle uses MAX(created_at) as its watermark and skips 0035, so the
    // guard must match it and leave the column absent (no stray column).
    dbh.sqlite.prepare('DELETE FROM __drizzle_migrations WHERE created_at = ?').run(1794176949635)
    repairAgentSessionTaskOwnership(dbh.db)

    const after = dbh.sqlite.prepare('PRAGMA table_info(agent_session)').all() as { name: string }[]
    const names = after.map((column) => column.name)
    expect(names).not.toContain('task_schedule_id')
    expect(names).toContain('task_id')
    // Idempotent: second run is a no-op.
    repairAgentSessionTaskOwnership(dbh.db)
    expect(
      (dbh.sqlite.prepare('PRAGMA table_info(agent_session)').all() as { name: string }[]).map((column) => column.name)
    ).not.toContain('task_schedule_id')
  })

  it('marks 0035 applied instead of backfilling when the schema is already migrated', async () => {
    const { repairAgentSessionTaskOwnership } = await import('@data/db/repairAgentSessionTaskOwnership')
    // Remove 0035 and every later migration so the watermark sits before 0035
    // while the schema still carries the new `task_id` column.
    dbh.sqlite.prepare('DELETE FROM __drizzle_migrations WHERE created_at >= ?').run(1794176949635)
    const maxRow = dbh.sqlite.prepare('SELECT MAX(created_at) AS max FROM __drizzle_migrations').get() as {
      max: number | null
    }
    expect(maxRow.max === null || maxRow.max < 1794176949635).toBe(true)

    repairAgentSessionTaskOwnership(dbh.db)

    // No stray column: backfilling all rows would turn one-off sessions into
    // reuse targets and violate the partial unique index.
    const names = (dbh.sqlite.prepare('PRAGMA table_info(agent_session)').all() as { name: string }[]).map(
      (column) => column.name
    )
    expect(names).not.toContain('task_schedule_id')
    expect(names).toContain('task_id')
    // 0035 recorded so the replay is skipped; later migrations still run.
    const has0035 = dbh.sqlite
      .prepare('SELECT 1 AS one FROM __drizzle_migrations WHERE created_at = ?')
      .get(1794176949635) as { one?: number } | undefined
    expect(has0035?.one).toBe(1)
  })
})

describe('agentSessionPersistLimits integration (#24453)', () => {
  const dbh = setupTestDatabase()
  const SESSION_ID = 'persist-limit-session'

  async function seedSession() {
    const workspaceId = `workspace-${SESSION_ID}`
    dbh.db
      .insert(agentWorkspaceTable)
      .values({
        id: workspaceId,
        name: workspaceId,
        path: `/tmp/${workspaceId}`,
        type: 'user',
        orderKey: `workspace-${SESSION_ID}`
      })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({
        id: SESSION_ID,
        name: SESSION_ID,
        orderKey: SESSION_ID,
        workspaceId,
        createdAt: 0,
        lastActivityAt: 0,
        updatedAt: 0
      })
      .run()
  }

  beforeEach(async () => {
    notifyDataApiDataChangeMock.mockClear()
    await seedSession()
  })

  it('persists a very large tool result under the per-message limit', async () => {
    // ~10 MB tool payload — the scale that grew a real database to 19.5 GB.
    const hugeOutput = { content: 'p'.repeat(10 * 1024 * 1024) }
    const saved = agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: {
        role: 'assistant',
        status: 'success',
        data: {
          parts: [
            { type: 'text', text: 'Done reading' },
            {
              type: 'dynamic-tool',
              toolName: 'Read',
              toolCallId: 'call-huge',
              state: 'output-available',
              input: { path: 'large.pdf' },
              output: hugeOutput
            }
          ]
        }
      }
    })

    // Returned entity keeps conversation structure (both parts, toolCallId intact).
    expect(saved.data.parts).toHaveLength(2)
    expect(saved.data.parts?.[1]).toMatchObject({ toolCallId: 'call-huge' })

    // Stored part rows stay small (deferred ref, not the full payload).
    const storedParts = dbh.db
      .select({ payload: agentSessionMessagePartTable.payload })
      .from(agentSessionMessagePartTable)
      .where(eq(agentSessionMessagePartTable.messageId, saved.id))
      .all()
      .map((row) => row.payload)
    expect(Buffer.byteLength(JSON.stringify(storedParts), 'utf8')).toBeLessThan(64 * 1024)

    // Sidecar row itself is capped — this is the row that reached 493.7 MB.
    const sidecarRows = dbh.db.select().from(agentSessionToolOutputTable).all()
    expect(sidecarRows).toHaveLength(1)
    const sidecarSerialized =
      typeof sidecarRows[0].output === 'string' ? sidecarRows[0].output : JSON.stringify(sidecarRows[0].output)
    const sidecarBytes = Buffer.byteLength(sidecarSerialized, 'utf8')
    expect(sidecarBytes).toBeLessThanOrEqual(MAX_PERSISTED_TOOL_OUTPUT_BYTES)

    // Total persisted bytes for the message stay under the per-message budget.
    const totalPersisted =
      Buffer.byteLength(JSON.stringify(storedParts), 'utf8') +
      sidecarRows.reduce((sum, row) => {
        const serialized = typeof row.output === 'string' ? row.output : JSON.stringify(row.output)
        return sum + Buffer.byteLength(serialized, 'utf8')
      }, 0)
    expect(totalPersisted).toBeLessThanOrEqual(MAX_PERSISTED_MESSAGE_BYTES)

    // Full read still hydrates (truncated) without throwing.
    const hydrated = agentSessionMessageService.getSessionMessage(SESSION_ID, saved.id)
    expect(hydrated.data.parts).toHaveLength(2)
  })

  it('persists a very large reasoning block under the per-message limit', async () => {
    const saved = agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: {
        role: 'assistant',
        status: 'success',
        data: {
          parts: [{ type: 'reasoning', text: 'r'.repeat(3 * 1024 * 1024) } as never]
        }
      }
    })
    const storedParts = dbh.db
      .select({ payload: agentSessionMessagePartTable.payload })
      .from(agentSessionMessagePartTable)
      .where(eq(agentSessionMessagePartTable.messageId, saved.id))
      .all()
      .map((row) => row.payload)
    expect(Buffer.byteLength(JSON.stringify(storedParts), 'utf8')).toBeLessThanOrEqual(MAX_PERSISTED_MESSAGE_BYTES)
  })
})
