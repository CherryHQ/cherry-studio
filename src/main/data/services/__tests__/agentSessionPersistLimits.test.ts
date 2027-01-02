import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { resolveMigrationsPath } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessagePartTable, agentSessionToolOutputTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import {
  capAgentMessagePartsForPersist,
  capToolOutputSerializedForPersist,
  capToolOutputValueForPersist,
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

  it('squeezes a small incoming batch into a tiny remaining budget without breaching the cap', () => {
    // Pending reply at 5,242,780 bytes with 100 bytes left: the completion
    // must shrink to fit instead of being written unchanged over the cap.
    const parts = [{ type: 'text' as const, text: 'c'.repeat(300) }]
    const budgeted = enforceAgentMessagePersistBudget(parts, [], 100, { minItemBytes: 64 })
    const total = budgeted.parts.reduce((sum, part) => sum + utf8ByteLength(JSON.stringify(part)), 0)
    expect(total).toBeLessThanOrEqual(100)
    // The single part is squeezed in place (no drops, identity retained).
    expect(budgeted.parts).toHaveLength(1)
    expect(budgeted.retainedOriginalIndices).toEqual([0])
  })

  it('keeps retained part indices aligned when the fallback drops parts', () => {
    // 9,987 small text parts: the minimal structure alone exceeds the cap, so
    // the fallback must drop parts while reporting which originals survived —
    // rebuilding with the full ID list would throw `part-length-mismatch`.
    const many = Array.from({ length: 9987 }, (_, index) => ({
      type: 'text' as const,
      text: `p${index}-` + 'v'.repeat(500)
    }))
    const budgeted = enforceAgentMessagePersistBudget(many, [])
    const total = budgeted.parts.reduce((sum, part) => sum + utf8ByteLength(JSON.stringify(part)), 0)
    expect(total).toBeLessThanOrEqual(MAX_PERSISTED_MESSAGE_BYTES)
    expect(budgeted.parts.length).toBe(budgeted.retainedOriginalIndices.length)
    expect(budgeted.parts.length).toBeLessThan(many.length)
    // Strictly increasing original indices: order preserved, no duplicates.
    for (let index = 1; index < budgeted.retainedOriginalIndices.length; index += 1) {
      expect(budgeted.retainedOriginalIndices[index]).toBeGreaterThan(budgeted.retainedOriginalIndices[index - 1])
    }
  })

  it('keeps the data-agent-plan entries shape when bounding oversized plans', () => {
    const entries = Array.from({ length: 200 }, (_, index) => ({
      content: `step-${index} ` + 's'.repeat(6000),
      priority: 'medium' as const,
      status: 'pending' as const
    }))
    const parts = capAgentMessagePartsForPersist([{ type: 'data-agent-plan', data: { entries } }] as never)
    expect(parts).toHaveLength(1)
    const data = (parts[0] as unknown as { data: unknown }).data as { entries?: unknown }
    // The layout reads `part.data.entries.length` and the block safe-parses
    // the plan schema — the preview envelope (no `entries`) would throw.
    expect(Array.isArray(data.entries)).toBe(true)
    expect(utf8ByteLength(JSON.stringify(parts[0]))).toBeLessThanOrEqual(MAX_PERSISTED_MESSAGE_BYTES)
    const budgeted = enforceAgentMessagePersistBudget(parts, [])
    const total = budgeted.parts.reduce((sum, part) => sum + utf8ByteLength(JSON.stringify(part)), 0)
    expect(total).toBeLessThanOrEqual(MAX_PERSISTED_MESSAGE_BYTES)
    for (const part of budgeted.parts) {
      const bounded = (part as unknown as { data: { entries?: unknown } }).data
      expect(Array.isArray(bounded.entries)).toBe(true)
    }
  })

  it('retains a bounded single plan entry instead of dropping the plan', () => {
    // A valid plan with one 600 KiB entry: truncation must reserve wrapper
    // space so save-and-reopen keeps one bounded entry, not `{ entries: [] }`.
    const entries = [{ content: 'x'.repeat(600 * 1024), priority: 'medium' as const, status: 'pending' as const }]
    const parts = capAgentMessagePartsForPersist([{ type: 'data-agent-plan', data: { entries } }] as never)
    expect(parts).toHaveLength(1)
    const data = (parts[0] as unknown as { data: unknown }).data as { entries?: unknown[] }
    expect(Array.isArray(data.entries)).toBe(true)
    expect(data.entries!.length).toBe(1)
    expect(utf8ByteLength(JSON.stringify(parts[0]))).toBeLessThanOrEqual(MAX_PERSISTED_MESSAGE_BYTES)
  })

  it('caps externalized media refs that expand past the sidecar budget via repeated sourcePath', () => {
    // Reviewer scenario: an MCP tool receives a 2,048-char path and returns
    // 2,500 tiny images. Externalization copies the path into every
    // image_ref, expanding ~355 KiB of inline blocks to >5 MiB of refs —
    // past both the 1 MiB sidecar cap and the 5 MiB message budget.
    const longPath = 'p'.repeat(2048)
    const refs = Array.from({ length: 2500 }, () => ({
      type: 'image_ref',
      fileEntryId: 'file-entry-1',
      mimeType: 'image/png',
      bytes: 10,
      sourcePath: longPath
    }))
    expect(utf8ByteLength(JSON.stringify(refs))).toBeGreaterThan(MAX_PERSISTED_MESSAGE_BYTES)
    const capped = capToolOutputValueForPersist(refs)
    expect(utf8ByteLength(JSON.stringify(capped))).toBeLessThanOrEqual(MAX_PERSISTED_TOOL_OUTPUT_BYTES)
    // Dropping the repeated provenance preserves every ref hydratably.
    expect(Array.isArray(capped)).toBe(true)
    expect(capped).toHaveLength(2500)
    for (const block of capped as Array<Record<string, unknown>>) {
      expect(block.type).toBe('image_ref')
      expect(block.sourcePath).toBeUndefined()
    }
    // Same expansion inside an MCP `{ content: [...] }` envelope.
    const cappedContent = capToolOutputValueForPersist({ content: refs })
    expect(utf8ByteLength(JSON.stringify(cappedContent))).toBeLessThanOrEqual(MAX_PERSISTED_TOOL_OUTPUT_BYTES)
    expect((cappedContent as { content: unknown[] }).content).toHaveLength(2500)
  })

  it('keeps the longest fitting media-block prefix when refs alone exceed the sidecar budget', () => {
    const refs = Array.from({ length: 20_000 }, (_, index) => ({
      type: 'image_ref',
      fileEntryId: `file-entry-${index}`,
      mimeType: 'image/png',
      bytes: 10
    }))
    const capped = capToolOutputValueForPersist({ content: refs })
    expect(utf8ByteLength(JSON.stringify(capped))).toBeLessThanOrEqual(MAX_PERSISTED_TOOL_OUTPUT_BYTES)
    const content = (capped as { content: Array<Record<string, unknown>> }).content
    // A fitting prefix of refs survives, followed by the truncation marker.
    expect(content.length).toBeGreaterThan(1)
    expect(content.length).toBeLessThan(20_000)
    expect(content[0]).toMatchObject({ type: 'image_ref', fileEntryId: 'file-entry-0' })
    expect(content[content.length - 1]).toMatchObject({ type: 'text' })
    expect(String(content[content.length - 1].text)).toContain('truncated for storage')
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
    repairAgentSessionTaskOwnership(dbh.db, resolveMigrationsPath())
    expect(
      (dbh.sqlite.prepare('PRAGMA table_info(agent_session)').all() as { name: string }[]).map((column) => column.name)
    ).not.toContain('task_schedule_id')

    // Simulate the watermark gap: 0035 row absent but a later row present.
    // Drizzle uses MAX(created_at) as its watermark and skips 0035, so the
    // guard must match it and leave the column absent (no stray column).
    dbh.sqlite.prepare('DELETE FROM __drizzle_migrations WHERE created_at = ?').run(1794176949635)
    repairAgentSessionTaskOwnership(dbh.db, resolveMigrationsPath())

    const after = dbh.sqlite.prepare('PRAGMA table_info(agent_session)').all() as { name: string }[]
    const names = after.map((column) => column.name)
    expect(names).not.toContain('task_schedule_id')
    expect(names).toContain('task_id')
    // Idempotent: second run is a no-op.
    repairAgentSessionTaskOwnership(dbh.db, resolveMigrationsPath())
    expect(
      (dbh.sqlite.prepare('PRAGMA table_info(agent_session)').all() as { name: string }[]).map((column) => column.name)
    ).not.toContain('task_schedule_id')
  })

  it('marks 0035 applied with the canonical hash instead of backfilling when the schema is already migrated', async () => {
    const { repairAgentSessionTaskOwnership } = await import('@data/db/repairAgentSessionTaskOwnership')
    // Remove 0035 and every later migration so the watermark sits before 0035
    // while the schema still carries the new `task_id` column.
    dbh.sqlite.prepare('DELETE FROM __drizzle_migrations WHERE created_at >= ?').run(1794176949635)
    const maxRow = dbh.sqlite.prepare('SELECT MAX(created_at) AS max FROM __drizzle_migrations').get() as {
      max: number | null
    }
    expect(maxRow.max === null || maxRow.max < 1794176949635).toBe(true)

    repairAgentSessionTaskOwnership(dbh.db, resolveMigrationsPath())

    // No stray column: backfilling all rows would turn one-off sessions into
    // reuse targets and violate the partial unique index.
    const names = (dbh.sqlite.prepare('PRAGMA table_info(agent_session)').all() as { name: string }[]).map(
      (column) => column.name
    )
    expect(names).not.toContain('task_schedule_id')
    expect(names).toContain('task_id')
    // 0035 recorded with its canonical bundled hash (not a placeholder), so
    // the replay is skipped and restore's exact prefix check still admits the
    // database. Later migrations still run.
    const recorded = dbh.sqlite
      .prepare('SELECT hash, created_at FROM __drizzle_migrations WHERE created_at = ?')
      .get(1794176949635) as { hash: string; created_at: number } | undefined
    const canonical = readMigrationFiles({ migrationsFolder: resolveMigrationsPath() }).find(
      (migration) => migration.folderMillis === 1794176949635
    )
    expect(canonical).toBeDefined()
    expect(recorded?.hash).toBe(canonical?.hash)
  })

  it('does not vouch for 0035 when an earlier journal row is missing', async () => {
    const { repairAgentSessionTaskOwnership } = await import('@data/db/repairAgentSessionTaskOwnership')
    // A gapped chain (canonical 0034 present but an earlier row missing) is
    // rejected by restore's exact prefix check, so the repair must not append
    // 0035 — the database should fail loudly in `migrate()` instead.
    const bundled = readMigrationFiles({ migrationsFolder: resolveMigrationsPath() })
    const before0035 = bundled
      .filter((migration) => migration.folderMillis < 1794176949635)
      .sort((a, b) => a.folderMillis - b.folderMillis)
    expect(before0035.length).toBeGreaterThan(1)
    const gapWhen = before0035[0].folderMillis
    dbh.sqlite.prepare('DELETE FROM __drizzle_migrations WHERE created_at = ?').run(1794176949635)
    dbh.sqlite.prepare('DELETE FROM __drizzle_migrations WHERE created_at = ?').run(gapWhen)
    repairAgentSessionTaskOwnership(dbh.db, resolveMigrationsPath())
    const recorded = dbh.sqlite
      .prepare('SELECT hash FROM __drizzle_migrations WHERE created_at = ?')
      .get(1794176949635) as { hash: string } | undefined
    expect(recorded).toBeUndefined()
  })

  it('leaves the journal alone when the migration folder stops before 0035', async () => {
    const { copyMigrationPrefix } = await import('@test-helpers/db/internal/migrationsPath')
    const { repairAgentSessionTaskOwnership } = await import('@data/db/repairAgentSessionTaskOwnership')
    // Fixture folder truncated before 0035 (like `replayMigration` builds for
    // earlier tags): inserting a 0035 row would lift the watermark past the
    // fixture tip and silently skip the migration under test.
    const fixture = mkdtempSync(join(tmpdir(), 'cs-repair-0035-prefix-'))
    copyMigrationPrefix(fixture, '0035_agent_session_task_ownership')
    const before = (
      dbh.sqlite.prepare('SELECT hash, created_at FROM __drizzle_migrations ORDER BY created_at').all() as {
        hash: string
        created_at: number
      }[]
    ).length
    repairAgentSessionTaskOwnership(dbh.db, fixture)
    expect(
      (
        dbh.sqlite.prepare('SELECT hash, created_at FROM __drizzle_migrations ORDER BY created_at').all() as {
          hash: string
          created_at: number
        }[]
      ).length
    ).toBe(before)
    expect(
      (dbh.sqlite.prepare('PRAGMA table_info(agent_session)').all() as { name: string }[]).map((column) => column.name)
    ).not.toContain('task_schedule_id')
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

  it('round-trips an archived tool result that crosses the sidecar cap through both readers', async () => {
    // Deferred wrapper `{ output, resultProviderMetadata }` over 1 MiB: the
    // cap must preserve a valid wrapper (or a handled envelope) so full
    // hydration and the dedicated tool-output query both keep working.
    const saved = agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: {
        role: 'assistant',
        status: 'success',
        data: {
          parts: [
            {
              type: 'dynamic-tool',
              toolName: 'Read',
              toolCallId: 'call-archived',
              state: 'output-available',
              input: { path: 'large.pdf' },
              output: { content: 'a'.repeat(Math.floor(1.2 * 1024 * 1024)) },
              resultProviderMetadata: { pi: { model: 'test-model' } }
            }
          ]
        }
      }
    })
    const sidecarRows = dbh.db.select().from(agentSessionToolOutputTable).all()
    expect(sidecarRows).toHaveLength(1)
    const sidecarSerialized =
      typeof sidecarRows[0].output === 'string' ? sidecarRows[0].output : JSON.stringify(sidecarRows[0].output)
    expect(Buffer.byteLength(sidecarSerialized, 'utf8')).toBeLessThanOrEqual(MAX_PERSISTED_TOOL_OUTPUT_BYTES)

    // Full read hydrates without throwing.
    const hydrated = agentSessionMessageService.getSessionMessage(SESSION_ID, saved.id)
    expect(hydrated.data.parts).toHaveLength(1)

    // Dedicated tool-output query resolves the archived `$.output`.
    const toolOutput = agentSessionMessageService.getSessionToolOutput(SESSION_ID, saved.id, 'call-archived')
    expect(toolOutput.found).toBe(true)
    const range = agentSessionMessageService.getSessionToolOutputRange(SESSION_ID, saved.id, 'call-archived', 0)
    expect(range).not.toBeNull()
    expect(range).not.toBeUndefined()
  })

  it('settles streaming text over retained tool sidecars within the per-message limit', async () => {
    // Five ~960 KiB tool outputs already saved + ~384 KiB streaming text.
    // Settlement must budget new part rows together with retained sidecars.
    const pending = agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: { role: 'assistant', status: 'pending', data: { parts: [] } }
    })
    const messageId = pending.id
    const order: string[] = []
    for (let index = 0; index < 5; index += 1) {
      const partId = `settle-tool-${index}`
      order.push(partId)
      const persisted = agentSessionMessageService.saveCompletedMessageParts(SESSION_ID, messageId, {
        order: [...order],
        parts: new Map([
          [
            partId,
            {
              type: 'dynamic-tool' as const,
              toolName: 'Read',
              toolCallId: `call-settle-${index}`,
              state: 'output-available' as const,
              input: { path: `f${index}.pdf` },
              output: { content: 'o'.repeat(960 * 1024) }
            }
          ]
        ])
      })
      expect(persisted).toEqual([partId])
    }
    const stored = agentSessionMessageService.getStoredMessageParts(SESSION_ID, messageId)
    const storedPayloads = stored.map((entry) => entry.payload)
    const textPart = { type: 'text' as const, text: 't'.repeat(384 * 1024) }
    const settled = agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      partIds: [...stored.map((entry) => entry.partId), 'settle-text'],
      message: {
        id: messageId,
        role: 'assistant',
        status: 'success',
        data: { parts: [...storedPayloads, textPart] }
      }
    })
    expect(settled.id).toBe(messageId)
    const storedParts = dbh.db
      .select({ payload: agentSessionMessagePartTable.payload })
      .from(agentSessionMessagePartTable)
      .where(eq(agentSessionMessagePartTable.messageId, messageId))
      .all()
      .map((row) => row.payload)
    const sidecarRows = dbh.db.select().from(agentSessionToolOutputTable).all()
    const total =
      storedParts.reduce((sum, payload) => sum + Buffer.byteLength(JSON.stringify(payload), 'utf8'), 0) +
      sidecarRows.reduce((sum, row) => {
        const serialized = typeof row.output === 'string' ? row.output : JSON.stringify(row.output)
        return sum + Buffer.byteLength(serialized, 'utf8')
      }, 0)
    expect(total).toBeLessThanOrEqual(MAX_PERSISTED_MESSAGE_BYTES)
    // #24453: near-cap settlement must preserve deferred refs on retained
    // tool parts — stripping `$deferredToolResult` while keeping the part
    // leaves history unable to hydrate and lets incremental cleanup delete the
    // unreferenced sidecar.
    const hydratedSettled = agentSessionMessageService.getSessionMessage(SESSION_ID, messageId)
    expect(hydratedSettled.data.parts?.length).toBeGreaterThanOrEqual(6)
    for (let index = 0; index < 5; index += 1) {
      const toolOutput = agentSessionMessageService.getSessionToolOutput(SESSION_ID, messageId, `call-settle-${index}`)
      expect(toolOutput.found).toBe(true)
    }
  })

  it('saves a message that crosses the fallback threshold with retained part identities', async () => {
    // ~10k small parts: the squeezed structure alone exceeds the cap, so the
    // fallback drops parts. Rebuilding with the full ID list would throw
    // `part-length-mismatch` and abort the write.
    const parts = Array.from({ length: 10_000 }, (_, index) => ({
      type: 'text' as const,
      text: `part-${index}-` + 'v'.repeat(600)
    }))
    const saved = agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: { role: 'assistant', status: 'success', data: { parts } }
    })
    const storedParts = dbh.db
      .select({ payload: agentSessionMessagePartTable.payload })
      .from(agentSessionMessagePartTable)
      .where(eq(agentSessionMessagePartTable.messageId, saved.id))
      .all()
      .map((row) => row.payload)
    // The fallback shed parts (the returned entity keeps the live parts, the
    // stored rows hold the budgeted body).
    expect(storedParts.length).toBeLessThan(parts.length)
    expect(storedParts.length).toBeGreaterThan(0)
    // Same accounting as the budget: one row per part (array commas excluded).
    const storedBytes = storedParts.reduce((sum, payload) => sum + Buffer.byteLength(JSON.stringify(payload)), 0)
    expect(storedBytes).toBeLessThanOrEqual(MAX_PERSISTED_MESSAGE_BYTES)

    // Read-back works and part IDs stay unique.
    const hydrated = agentSessionMessageService.getSessionMessage(SESSION_ID, saved.id)
    expect(hydrated.data.parts).toHaveLength(storedParts.length)
  })

  it('caps media-externalization rewrites of offloaded tool outputs within both budgets', async () => {
    // The stored inline result fits the budgets; externalizing its 2,500
    // tiny images copies the 2,048-char input path into every image_ref and
    // would expand the sidecar past 5 MiB. `replaceToolOutputMedia` must
    // re-cap the expanded representation before rewriting it.
    const longPath = 'p'.repeat(2048)
    const saved = agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: {
        role: 'assistant',
        status: 'success',
        data: {
          parts: [
            {
              type: 'dynamic-tool',
              toolName: 'mcp_shot',
              toolCallId: 'call-media',
              state: 'output-available',
              input: { path: longPath },
              output: Array.from({ length: 2500 }, () => ({
                type: 'image',
                mimeType: 'image/png',
                data: 'AA=='
              }))
            }
          ]
        }
      }
    })
    const sidecarsBefore = dbh.db
      .select()
      .from(agentSessionToolOutputTable)
      .where(eq(agentSessionToolOutputTable.messageId, saved.id))
      .all()
    expect(sidecarsBefore).toHaveLength(1)
    const sidecarSerializedBefore =
      typeof sidecarsBefore[0].output === 'string' ? sidecarsBefore[0].output : JSON.stringify(sidecarsBefore[0].output)
    expect(Buffer.byteLength(sidecarSerializedBefore, 'utf8')).toBeLessThanOrEqual(MAX_PERSISTED_TOOL_OUTPUT_BYTES)

    const externalized = Array.from({ length: 2500 }, () => ({
      type: 'image_ref',
      fileEntryId: 'file-entry-1',
      mimeType: 'image/png',
      bytes: 1,
      sourcePath: longPath
    }))
    expect(Buffer.byteLength(JSON.stringify(externalized), 'utf8')).toBeGreaterThan(MAX_PERSISTED_MESSAGE_BYTES)
    expect(
      agentSessionMessageService.replaceToolOutputMedia(SESSION_ID, saved.id, [
        { partId: sidecarsBefore[0].partId, toolCallId: 'call-media', output: externalized }
      ])
    ).toBe(true)

    const sidecarRows = dbh.db
      .select()
      .from(agentSessionToolOutputTable)
      .where(eq(agentSessionToolOutputTable.messageId, saved.id))
      .all()
    expect(sidecarRows).toHaveLength(1)
    const sidecarSerialized =
      typeof sidecarRows[0].output === 'string' ? sidecarRows[0].output : JSON.stringify(sidecarRows[0].output)
    expect(Buffer.byteLength(sidecarSerialized, 'utf8')).toBeLessThanOrEqual(MAX_PERSISTED_TOOL_OUTPUT_BYTES)

    const storedParts = dbh.db
      .select({ payload: agentSessionMessagePartTable.payload })
      .from(agentSessionMessagePartTable)
      .where(eq(agentSessionMessagePartTable.messageId, saved.id))
      .all()
      .map((row) => row.payload)
    const total =
      storedParts.reduce((sum, payload) => sum + Buffer.byteLength(JSON.stringify(payload), 'utf8'), 0) +
      Buffer.byteLength(sidecarSerialized, 'utf8')
    expect(total).toBeLessThanOrEqual(MAX_PERSISTED_MESSAGE_BYTES)

    // Retained refs stay hydratable through the dedicated tool-output read.
    const toolOutput = agentSessionMessageService.getSessionToolOutput(SESSION_ID, saved.id, 'call-media')
    expect(toolOutput.found).toBe(true)
    if (toolOutput.found) {
      const blocks = toolOutput.output as Array<{ type?: unknown }>
      expect(Array.isArray(blocks)).toBe(true)
      expect(blocks.length).toBeGreaterThan(0)
      expect(blocks[0].type).toBe('image_ref')
    }
    const hydrated = agentSessionMessageService.getSessionMessage(SESSION_ID, saved.id)
    expect(hydrated.data.parts).toHaveLength(1)
  })

  it('caps media-externalization rewrites of inline tool outputs within both budgets', async () => {
    const longPath = 'p'.repeat(2048)
    const saved = agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: {
        role: 'assistant',
        status: 'success',
        data: {
          parts: [
            {
              type: 'dynamic-tool',
              toolName: 'mcp_shot',
              toolCallId: 'call-inline-media',
              state: 'output-available',
              input: { path: '/tmp/shot.png' },
              output: { content: [{ type: 'image', mimeType: 'image/png', data: 'AA==' }] }
            }
          ]
        }
      }
    })
    const partRows = dbh.db
      .select({ id: agentSessionMessagePartTable.id, payload: agentSessionMessagePartTable.payload })
      .from(agentSessionMessagePartTable)
      .where(eq(agentSessionMessagePartTable.messageId, saved.id))
      .all()
    expect(partRows).toHaveLength(1)
    const sidecarsBefore = dbh.db
      .select()
      .from(agentSessionToolOutputTable)
      .where(eq(agentSessionToolOutputTable.messageId, saved.id))
      .all()
    expect(sidecarsBefore).toHaveLength(0)

    const externalized = {
      content: Array.from({ length: 2500 }, () => ({
        type: 'image_ref',
        fileEntryId: 'file-entry-1',
        mimeType: 'image/png',
        bytes: 1,
        sourcePath: longPath
      }))
    }
    expect(
      agentSessionMessageService.replaceToolOutputMedia(SESSION_ID, saved.id, [
        { partId: partRows[0].id, toolCallId: 'call-inline-media', output: externalized }
      ])
    ).toBe(true)

    const storedParts = dbh.db
      .select({ payload: agentSessionMessagePartTable.payload })
      .from(agentSessionMessagePartTable)
      .where(eq(agentSessionMessagePartTable.messageId, saved.id))
      .all()
      .map((row) => row.payload)
    const storedBytes = storedParts.reduce(
      (sum, payload) => sum + Buffer.byteLength(JSON.stringify(payload), 'utf8'),
      0
    )
    // Inline output is capped at the per-result budget (plus part overhead).
    expect(storedBytes).toBeLessThanOrEqual(MAX_PERSISTED_TOOL_OUTPUT_BYTES + 4096)
    expect(storedBytes).toBeLessThanOrEqual(MAX_PERSISTED_MESSAGE_BYTES)

    const hydrated = agentSessionMessageService.getSessionMessage(SESSION_ID, saved.id)
    expect(hydrated.data.parts).toHaveLength(1)
    const output = (hydrated.data.parts![0] as unknown as { output: { content: Array<{ type?: unknown }> } }).output
    expect(output.content.length).toBeGreaterThan(0)
    expect(output.content[0].type).toBe('image_ref')
  })

  it('caps media-externalization rewrites of ACP-wrapped tool outputs within both budgets', async () => {
    const longPath = 'p'.repeat(2048)
    const saved = agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: {
        role: 'assistant',
        status: 'success',
        data: {
          parts: [
            {
              type: 'dynamic-tool',
              toolName: 'mcp_shot',
              toolCallId: 'call-acp-media',
              state: 'output-available',
              input: { path: longPath },
              output: Array.from({ length: 2500 }, () => ({
                type: 'content',
                content: { type: 'image', mimeType: 'image/png', data: 'AA==' }
              }))
            }
          ]
        }
      }
    })
    const partRows = dbh.db
      .select({ id: agentSessionMessagePartTable.id, payload: agentSessionMessagePartTable.payload })
      .from(agentSessionMessagePartTable)
      .where(eq(agentSessionMessagePartTable.messageId, saved.id))
      .all()
    expect(partRows).toHaveLength(1)

    const externalized = Array.from({ length: 2500 }, () => ({
      type: 'content',
      content: { type: 'image_ref', fileEntryId: 'file-entry-1', mimeType: 'image/png', bytes: 1, sourcePath: longPath }
    }))
    expect(Buffer.byteLength(JSON.stringify(externalized), 'utf8')).toBeGreaterThan(MAX_PERSISTED_MESSAGE_BYTES)
    expect(
      agentSessionMessageService.replaceToolOutputMedia(SESSION_ID, saved.id, [
        { partId: partRows[0].id, toolCallId: 'call-acp-media', output: externalized }
      ])
    ).toBe(true)

    const storedParts = dbh.db
      .select({ payload: agentSessionMessagePartTable.payload })
      .from(agentSessionMessagePartTable)
      .where(eq(agentSessionMessagePartTable.messageId, saved.id))
      .all()
      .map((row) => row.payload)
    const sidecarRows = dbh.db
      .select()
      .from(agentSessionToolOutputTable)
      .where(eq(agentSessionToolOutputTable.messageId, saved.id))
      .all()
    const sidecarBytes = sidecarRows.reduce((sum, row) => {
      const serialized = typeof row.output === 'string' ? row.output : JSON.stringify(row.output)
      return sum + Buffer.byteLength(serialized, 'utf8')
    }, 0)
    for (const row of sidecarRows) {
      const serialized = typeof row.output === 'string' ? row.output : JSON.stringify(row.output)
      expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(MAX_PERSISTED_TOOL_OUTPUT_BYTES)
    }
    const total =
      storedParts.reduce((sum, payload) => sum + Buffer.byteLength(JSON.stringify(payload), 'utf8'), 0) + sidecarBytes
    expect(total).toBeLessThanOrEqual(MAX_PERSISTED_MESSAGE_BYTES)

    const hydrated = agentSessionMessageService.getSessionMessage(SESSION_ID, saved.id)
    expect(hydrated.data.parts).toHaveLength(1)
    const output = (hydrated.data.parts![0] as unknown as { output: unknown }).output
    const blocks = (Array.isArray(output) ? output : [output]) as Array<{
      type?: unknown
      content?: { type?: unknown }
    }>
    expect(blocks.length).toBeGreaterThan(0)
    expect(blocks[0].content?.type ?? blocks[0].type).toBe('image_ref')
  })

  it('caps media-externalization rewrites of archived outputs while preserving provider metadata', async () => {
    const longPath = 'p'.repeat(2048)
    const saved = agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: {
        role: 'assistant',
        status: 'success',
        data: {
          parts: [
            {
              type: 'dynamic-tool',
              toolName: 'mcp_shot',
              toolCallId: 'call-archived-media',
              state: 'output-available',
              input: { path: longPath },
              output: Array.from({ length: 2500 }, () => ({
                type: 'image',
                mimeType: 'image/png',
                data: 'AA=='
              })),
              // Large enough that the archived `{ output, resultProviderMetadata }`
              // wrapper itself exceeds the transport limit and is archived.
              resultProviderMetadata: { pi: { model: 'test-model', blob: 'm'.repeat(40 * 1024) } }
            }
          ]
        }
      }
    })
    const sidecarsBefore = dbh.db
      .select()
      .from(agentSessionToolOutputTable)
      .where(eq(agentSessionToolOutputTable.messageId, saved.id))
      .all()
    expect(sidecarsBefore).toHaveLength(1)
    expect(sidecarsBefore[0].output).toMatchObject({ resultProviderMetadata: { pi: { model: 'test-model' } } })

    const externalized = Array.from({ length: 2500 }, () => ({
      type: 'image_ref',
      fileEntryId: 'file-entry-1',
      mimeType: 'image/png',
      bytes: 1,
      sourcePath: longPath
    }))
    expect(
      agentSessionMessageService.replaceToolOutputMedia(SESSION_ID, saved.id, [
        { partId: sidecarsBefore[0].partId, toolCallId: 'call-archived-media', output: externalized }
      ])
    ).toBe(true)

    const sidecarRows = dbh.db
      .select()
      .from(agentSessionToolOutputTable)
      .where(eq(agentSessionToolOutputTable.messageId, saved.id))
      .all()
    expect(sidecarRows).toHaveLength(1)
    const sidecarSerialized =
      typeof sidecarRows[0].output === 'string' ? sidecarRows[0].output : JSON.stringify(sidecarRows[0].output)
    expect(Buffer.byteLength(sidecarSerialized, 'utf8')).toBeLessThanOrEqual(MAX_PERSISTED_TOOL_OUTPUT_BYTES)
    // The archived wrapper must survive the rewrite so hydration and the
    // dedicated tool-output query keep resolving `$.output`.
    const wrapper = JSON.parse(sidecarSerialized) as {
      output: Array<{ type?: unknown }>
      resultProviderMetadata?: { pi?: { model?: unknown; blob?: string } }
    }
    expect(wrapper.resultProviderMetadata?.pi?.model).toBe('test-model')
    expect(wrapper.resultProviderMetadata?.pi?.blob).toHaveLength(40 * 1024)
    expect(Array.isArray(wrapper.output)).toBe(true)
    expect(wrapper.output[0]?.type).toBe('image_ref')

    const toolOutput = agentSessionMessageService.getSessionToolOutput(SESSION_ID, saved.id, 'call-archived-media')
    expect(toolOutput.found).toBe(true)
    const hydrated = agentSessionMessageService.getSessionMessage(SESSION_ID, saved.id)
    expect(hydrated.data.parts).toHaveLength(1)
  })
})
