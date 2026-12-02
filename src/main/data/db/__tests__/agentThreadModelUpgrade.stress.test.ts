import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolveMigrationsPath } from '@test-helpers/db/internal/migrationsPath'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { applyMigrations } from '@data/db/applyMigrations'
import type { DbType } from '@data/db/types'

function releaseBaselineFolder(into: string, baselineTag: string): string {
  const source = resolveMigrationsPath()
  const journal = JSON.parse(readFileSync(join(source, 'meta', '_journal.json'), 'utf8')) as {
    entries: Array<{ idx: number; tag: string }>
  }
  const index = journal.entries.findIndex((entry) => entry.tag === baselineTag)
  if (index < 0) throw new Error(`Baseline migration not found: ${baselineTag}`)

  const kept = journal.entries.slice(0, index + 1)
  mkdirSync(join(into, 'meta'), { recursive: true })
  writeFileSync(join(into, 'meta', '_journal.json'), JSON.stringify({ ...journal, entries: kept }))
  for (const entry of kept) {
    copyFileSync(join(source, `${entry.tag}.sql`), join(into, `${entry.tag}.sql`))
  }
  return into
}

function explainPlanText(sqlite: Database.Database, sql: string, params: unknown[]): string {
  const rows = sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>
  return rows.map((r) => r.detail).join('\n')
}

describe('agent thread model upgrade scale stress & EXPLAIN QUERY PLAN (AC10)', () => {
  let tempDir: string
  let sqlite: Database.Database
  let db: DbType

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'cs-thread-stress-'))
    sqlite = new Database(join(tempDir, 'stress.db'))
    db = drizzle({ client: sqlite, casing: 'snake_case' })
  })

  afterEach(() => {
    sqlite.close()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it(
    'migrates 50,000+ messages, 100,000+ parts, 500+ contexts, 2,000-deep chains, and 20-way trees linearly with indexed query plans',
    { timeout: 60_000 },
    () => {
      applyMigrations(db, releaseBaselineFolder(join(tempDir, 'b0044'), '0044_agent_provider_storage'))

      const insertWs = sqlite.prepare(
        "INSERT INTO agent_workspace (id, name, path, type, order_key, created_at, updated_at) VALUES (?, ?, ?, 'user', 'a0', 100, 100)"
      )
      const insertAgent = sqlite.prepare(
        "INSERT INTO agent (id, type, name, instructions, order_key, created_at, updated_at) VALUES (?, 'pi-durable', ?, '', 'a0', 100, 100)"
      )
      const insertBackend = sqlite.prepare(
        "INSERT INTO agent_runtime_backend (id, locator, state, created_at, updated_at) VALUES (?, ?, 'bound', 100, 100)"
      )
      const insertSession = sqlite.prepare(
        "INSERT INTO agent_session (id, type, agent_id, name, workspace_id, active_node_id, order_key, last_activity_at, created_at, updated_at) VALUES (?, 'conversation', ?, ?, ?, ?, ?, ?, 100, 100)"
      )
      const insertMsg = sqlite.prepare(
        "INSERT INTO agent_session_message (id, session_id, role, parent_id, data, searchable_text, status, input_context_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, '', 'success', ?, ?, ?)"
      )
      const insertPart = sqlite.prepare(
        'INSERT INTO agent_session_message_part (id, message_id, session_id, seq, type, payload, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 100, 100)'
      )
      const insertCtx = sqlite.prepare(
        "INSERT INTO agent_session_context (id, session_id, backend_id, native_thread_id, binding_state, anchor_message_id, checkpoint_mapping, created_at, updated_at) VALUES (?, ?, ?, ?, 'bound', ?, ?, 100, 100)"
      )

      let msgCount = 0
      let partCount = 0
      let ctxCount = 0

      sqlite.exec('PRAGMA foreign_keys = OFF;')
      const seedTx = sqlite.transaction(() => {
        insertWs.run('ws-stress', 'Stress WS', '/tmp/stress')
        insertAgent.run('ag-stress', 'Stress Agent')

        // 25 shared Durable backends across 500+ sessions/contexts (simulating cloned/forked stores)
        for (let b = 0; b < 25; b++) {
          insertBackend.run(
            `b-stress-${b}`,
            JSON.stringify({ version: 1, kind: 'pi-durable', fileName: `stress-${b}.sqlite` })
          )
        }

        // 1. One 2,000-deep linear chain session
        insertSession.run('s-deep', 'ag-stress', 'Deep Chain', 'ws-stress', 'm-deep-2000', 'a0', 100)
        insertMsg.run('m-deep-root', 's-deep', 'root', null, '{}', null, 100, 100)
        msgCount++
        insertCtx.run('ctx-deep', 's-deep', 'b-stress-0', '1', 'm-deep-root', null)
        ctxCount++
        let prev = 'm-deep-root'
        for (let d = 1; d <= 2000; d++) {
          const id = `m-deep-${d}`
          const role = d % 2 === 1 ? 'user' : 'assistant'
          const data =
            role === 'assistant' && d % 20 === 0
              ? JSON.stringify({
                  runtimeAnchor: {
                    checkpoint: {
                      runtime: 'pi-durable',
                      fileName: 'stress-0.sqlite',
                      conversationId: '1',
                      entryId: `e-${d}`
                    }
                  }
                })
              : '{}'
          insertMsg.run(id, 's-deep', role, prev, data, role === 'user' ? 'ctx-deep' : null, 100 + d, 100 + d)
          msgCount++
          for (let q = 0; q < 2; q++) {
            insertPart.run(`p-deep-${d}-${q}`, id, 's-deep', q, 'text', '{"type":"text","text":"x"}')
            partCount++
          }
          prev = id
        }

        // 2. Five 20-way branching sessions (~500 msgs each)
        for (let w = 0; w < 5; w++) {
          const sid = `s-wide-${w}`
          const rootId = `m-wide-${w}-root`
          insertSession.run(sid, 'ag-stress', `Wide ${w}`, 'ws-stress', rootId, `b${w}`, 100)
          insertMsg.run(rootId, sid, 'root', null, '{}', null, 100, 100)
          msgCount++
          insertMsg.run(`m-wide-${w}-base-u`, sid, 'user', rootId, '{}', `ctx-wide-${w}-0`, 101, 101)
          insertMsg.run(`m-wide-${w}-base-a`, sid, 'assistant', `m-wide-${w}-base-u`, '{}', null, 102, 102)
          msgCount += 2
          insertCtx.run(`ctx-wide-${w}-0`, sid, `b-stress-${w % 25}`, '1', rootId, null)
          ctxCount++

          for (let br = 1; br <= 20; br++) {
            const ctxId = `ctx-wide-${w}-${br}`
            const firstBranchMsg = `m-wide-${w}-${br}-0`
            insertCtx.run(ctxId, sid, `b-stress-${(w + br) % 25}`, String(br + 1), firstBranchMsg, null)
            ctxCount++
            let bPrev = `m-wide-${w}-base-a`
            for (let step = 0; step < 24; step++) {
              const mid = `m-wide-${w}-${br}-${step}`
              const role = step % 2 === 0 ? 'user' : 'assistant'
              insertMsg.run(mid, sid, role, bPrev, '{}', step === 0 ? ctxId : null, 200 + step, 200 + step)
              msgCount++
              for (let q = 0; q < 2; q++) {
                insertPart.run(`p-w-${w}-${br}-${step}-${q}`, mid, sid, q, 'text', '{"type":"text","text":"w"}')
                partCount++
              }
              bPrev = mid
            }
          }
        }

        // 3. Fill remaining sessions up to 50,000+ messages and 100,000+ parts
        let sIdx = 0
        while (msgCount < 50_100 || partCount < 100_000) {
          const sid = `s-bulk-${sIdx}`
          const rootId = `m-bulk-${sIdx}-root`
          const lastId = `m-bulk-${sIdx}-100`
          insertSession.run(sid, 'ag-stress', `Bulk ${sIdx}`, 'ws-stress', lastId, `z${sIdx}`, 100 + sIdx)
          insertMsg.run(rootId, sid, 'root', null, '{}', null, 100, 100)
          msgCount++
          const ctxId = `ctx-bulk-${sIdx}`
          insertCtx.run(
            ctxId,
            sid,
            `b-stress-${sIdx % 25}`,
            String(10 + sIdx),
            rootId,
            JSON.stringify({
              fork: {
                [`m-bulk-${sIdx}-10`]: {
                  runtime: 'pi-durable',
                  fileName: `stress-${sIdx % 25}.sqlite`,
                  conversationId: String(10 + sIdx),
                  entryId: 'e10'
                }
              }
            })
          )
          ctxCount++
          let pId = rootId
          for (let k = 1; k <= 100; k++) {
            const mid = `m-bulk-${sIdx}-${k}`
            const role = k % 2 === 1 ? 'user' : 'assistant'
            insertMsg.run(mid, sid, role, pId, '{}', role === 'user' ? ctxId : null, 100 + k, 100 + k)
            msgCount++
            for (let q = 0; q < 2; q++) {
              insertPart.run(`p-b-${sIdx}-${k}-${q}`, mid, sid, q, 'text', '{"type":"text","text":"bulk"}')
              partCount++
            }
            pId = mid
          }
          sIdx++
        }
      })
      seedTx()
      sqlite.exec('PRAGMA foreign_keys = ON;')

      expect(msgCount).toBeGreaterThanOrEqual(50_000)
      expect(partCount).toBeGreaterThanOrEqual(100_000)
      expect(ctxCount).toBeGreaterThanOrEqual(500)

      const startMs = performance.now()
      applyMigrations(db, resolveMigrationsPath())
      const elapsedMs = performance.now() - startMs

      expect(elapsedMs).toBeLessThan(20_000)
      expect(sqlite.pragma('integrity_check', { simple: true })).toBe('ok')
      expect(sqlite.pragma('foreign_key_check')).toEqual([])

      // Deep chain tip inherited ctx-deep cleanly without O(N^2) recursion stalling
      expect(sqlite.prepare('SELECT context_id FROM agent_session_message WHERE id = ?').get('m-deep-2000')).toEqual({
        context_id: 'ctx-deep'
      })
      // 20-way sibling branch 17 attributed to its own branch context
      expect(sqlite.prepare('SELECT context_id FROM agent_session_message WHERE id = ?').get('m-wide-0-17-23')).toEqual(
        {
          context_id: 'ctx-wide-0-17'
        }
      )

      // EXPLAIN QUERY PLAN checks on the 5 hot query patterns (no full SCAN on large tables)
      const plans = [
        explainPlanText(sqlite, 'SELECT id, parent_id, context_id FROM agent_session_message WHERE id = ?', [
          'm-deep-2000'
        ]),
        explainPlanText(sqlite, 'SELECT id FROM agent_session_message WHERE context_id = ? LIMIT 1', ['ctx-deep']),
        explainPlanText(sqlite, 'SELECT id FROM agent_session_context WHERE session_id = ? AND status = ?', [
          's-deep',
          'active'
        ]),
        explainPlanText(
          sqlite,
          'SELECT id FROM agent_session_context WHERE durable_store_id = ? AND status IN (?, ?)',
          ['b-stress-0', 'pending', 'active']
        ),
        explainPlanText(
          sqlite,
          'SELECT checkpoint FROM agent_session_context_checkpoint WHERE context_id = ? AND message_id = ?',
          ['ctx-deep', 'm-deep-20']
        ),
        explainPlanText(sqlite, 'SELECT context_id FROM agent_session_context_checkpoint WHERE message_id = ?', [
          'm-deep-20'
        ])
      ]

      for (const plan of plans) {
        expect(plan).not.toMatch(/\bSCAN\b/)
      }
    }
  )
})
