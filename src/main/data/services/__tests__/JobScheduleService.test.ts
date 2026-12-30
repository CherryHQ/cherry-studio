import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'

import { jobScheduleTable } from '@data/db/schemas/job'
import { jobScheduleService } from '@data/services/JobScheduleService'
import type { Trigger } from '@shared/data/api/schemas/jobs'
import { JOB_ERROR_CODES } from '@shared/data/api/schemas/jobs'

describe('JobScheduleService', () => {
  const dbh = setupTestDatabase()

  const baseTrigger: Trigger = { kind: 'interval', ms: 60_000 }

  it('returns no schedules when the offset skips all matches without a limit', () => {
    jobScheduleService.create({
      type: 'agent.task',
      trigger: baseTrigger,
      jobInputTemplate: {},
      catchUpPolicy: { kind: 'skip-missed' }
    })

    expect(jobScheduleService.listAll({ type: 'agent.task', offset: 1 })).toEqual([])
  })

  describe('create', () => {
    it('writes singleton sentinel "" when name is undefined', async () => {
      const snap = jobScheduleService.create({
        type: 'agent.task',
        trigger: baseTrigger,
        jobInputTemplate: { foo: 'bar' },
        catchUpPolicy: { kind: 'skip-missed' }
      })

      // External snapshot: `null` (singleton)
      expect(snap.name).toBeNull()

      // Internal DB row: `''` (sentinel)
      const [row] = await dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, snap.id))
      expect(row.name).toBe('')
    })

    it('writes the supplied name when one is provided', async () => {
      const snap = jobScheduleService.create({
        type: 'agent.task',
        name: 'nightly-report',
        trigger: baseTrigger,
        jobInputTemplate: {},
        catchUpPolicy: { kind: 'skip-missed' }
      })

      expect(snap.name).toBe('nightly-report')
      const [row] = await dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, snap.id))
      expect(row.name).toBe('nightly-report')
    })

    it('throws SCHEDULE_SINGLETON_EXISTS when creating a second unnamed schedule for the same type', async () => {
      jobScheduleService.create({
        type: 'agent.task',
        trigger: baseTrigger,
        jobInputTemplate: {},
        catchUpPolicy: { kind: 'skip-missed' }
      })

      expect(() =>
        jobScheduleService.create({
          type: 'agent.task',
          trigger: baseTrigger,
          jobInputTemplate: {},
          catchUpPolicy: { kind: 'skip-missed' }
        })
      ).toThrow(JOB_ERROR_CODES.SCHEDULE_SINGLETON_EXISTS)
    })

    it('throws SCHEDULE_NAME_CONFLICT when (type, name) collides', async () => {
      jobScheduleService.create({
        type: 'agent.task',
        name: 'morning-digest',
        trigger: baseTrigger,
        jobInputTemplate: {},
        catchUpPolicy: { kind: 'skip-missed' }
      })

      expect(() =>
        jobScheduleService.create({
          type: 'agent.task',
          name: 'morning-digest',
          trigger: baseTrigger,
          jobInputTemplate: {},
          catchUpPolicy: { kind: 'skip-missed' }
        })
      ).toThrow(JOB_ERROR_CODES.SCHEDULE_NAME_CONFLICT)
    })

    it('throws SCHEDULE_NAME_INVALID when name starts with reserved "__" prefix', async () => {
      expect(() =>
        jobScheduleService.create({
          type: 'agent.task',
          name: '__system',
          trigger: baseTrigger,
          jobInputTemplate: {},
          catchUpPolicy: { kind: 'skip-missed' }
        })
      ).toThrow(JOB_ERROR_CODES.SCHEDULE_NAME_INVALID)
    })

    it('throws SCHEDULE_NAME_INVALID when name contains a control character', async () => {
      expect(() =>
        jobScheduleService.create({
          type: 'agent.task',
          name: 'has\ttab',
          trigger: baseTrigger,
          jobInputTemplate: {},
          catchUpPolicy: { kind: 'skip-missed' }
        })
      ).toThrow(JOB_ERROR_CODES.SCHEDULE_NAME_INVALID)
    })

    it('allows different types to each have their own singleton', async () => {
      const a = jobScheduleService.create({
        type: 'agent.task',
        trigger: baseTrigger,
        jobInputTemplate: {},
        catchUpPolicy: { kind: 'skip-missed' }
      })
      const b = jobScheduleService.create({
        type: 'knowledge.index-documents',
        trigger: baseTrigger,
        jobInputTemplate: {},
        catchUpPolicy: { kind: 'skip-missed' }
      })
      expect(a.name).toBeNull()
      expect(b.name).toBeNull()
    })
  })

  describe('update', () => {
    it('renames a schedule when patch.name is set to a valid value', async () => {
      const snap = jobScheduleService.create({
        type: 'agent.task',
        name: 'old-name',
        trigger: baseTrigger,
        jobInputTemplate: {},
        catchUpPolicy: { kind: 'skip-missed' }
      })

      const updated = jobScheduleService.update(snap.id, { name: 'new-name' })
      expect(updated?.name).toBe('new-name')
    })

    it('throws SCHEDULE_NAME_CONFLICT when patch.name collides with an existing row', async () => {
      jobScheduleService.create({
        type: 'agent.task',
        name: 'first',
        trigger: baseTrigger,
        jobInputTemplate: {},
        catchUpPolicy: { kind: 'skip-missed' }
      })
      const second = jobScheduleService.create({
        type: 'agent.task',
        name: 'second',
        trigger: baseTrigger,
        jobInputTemplate: {},
        catchUpPolicy: { kind: 'skip-missed' }
      })

      expect(() => jobScheduleService.update(second.id, { name: 'first' })).toThrow(
        JOB_ERROR_CODES.SCHEDULE_NAME_CONFLICT
      )
    })

    it('throws SCHEDULE_NAME_INVALID when patch.name violates the atom schema', async () => {
      const snap = jobScheduleService.create({
        type: 'agent.task',
        name: 'valid-name',
        trigger: baseTrigger,
        jobInputTemplate: {},
        catchUpPolicy: { kind: 'skip-missed' }
      })

      expect(() => jobScheduleService.update(snap.id, { name: 'has\nnewline' })).toThrow(
        JOB_ERROR_CODES.SCHEDULE_NAME_INVALID
      )
    })

    it('returns null when updating a non-existent id', async () => {
      const result = jobScheduleService.update('does-not-exist', { enabled: false })
      expect(result).toBeNull()
    })

    it('clears the name back to singleton when patch.name is explicitly null', async () => {
      const snap = jobScheduleService.create({
        type: 'agent.task',
        name: 'will-be-cleared',
        trigger: baseTrigger,
        jobInputTemplate: {},
        catchUpPolicy: { kind: 'skip-missed' }
      })

      const updated = jobScheduleService.update(snap.id, { name: null })
      expect(updated?.name).toBeNull()

      const [row] = await dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, snap.id))
      expect(row.name).toBe('')
    })
  })

  describe('getByTypeAndName', () => {
    it('returns the singleton row when called with name=""', async () => {
      const snap = jobScheduleService.create({
        type: 'agent.task',
        trigger: baseTrigger,
        jobInputTemplate: {},
        catchUpPolicy: { kind: 'skip-missed' }
      })

      const found = jobScheduleService.getByTypeAndName('agent.task', '')
      expect(found?.id).toBe(snap.id)
      expect(found?.name).toBeNull()
    })

    it('returns the named row when called with the matching name', async () => {
      const snap = jobScheduleService.create({
        type: 'agent.task',
        name: 'nightly',
        trigger: baseTrigger,
        jobInputTemplate: {},
        catchUpPolicy: { kind: 'skip-missed' }
      })

      const found = jobScheduleService.getByTypeAndName('agent.task', 'nightly')
      expect(found?.id).toBe(snap.id)
    })

    it('returns null when no row matches', async () => {
      const found = jobScheduleService.getByTypeAndName('agent.task', 'missing')
      expect(found).toBeNull()
    })
  })

  describe('listNamesForType', () => {
    it('returns user-visible names and filters out the singleton sentinel', async () => {
      jobScheduleService.create({
        type: 'agent.task',
        trigger: baseTrigger,
        jobInputTemplate: {},
        catchUpPolicy: { kind: 'skip-missed' }
      })
      jobScheduleService.create({
        type: 'agent.task',
        name: 'morning',
        trigger: baseTrigger,
        jobInputTemplate: {},
        catchUpPolicy: { kind: 'skip-missed' }
      })
      jobScheduleService.create({
        type: 'agent.task',
        name: 'evening',
        trigger: baseTrigger,
        jobInputTemplate: {},
        catchUpPolicy: { kind: 'skip-missed' }
      })

      const names = jobScheduleService.listNamesForType('agent.task')
      expect(names).toEqual(expect.arrayContaining(['morning', 'evening']))
      expect(names).toHaveLength(2)
      expect(names).not.toContain('')
    })

    it('returns an empty array when no schedule matches the type', async () => {
      const names = jobScheduleService.listNamesForType('unknown.type')
      expect(names).toEqual([])
    })
  })

  describe('nextRun invariants', () => {
    it('clears a due time when the trigger is replaced', () => {
      const schedule = jobScheduleService.create({
        type: 'agent.task',
        name: 'replace-trigger',
        trigger: baseTrigger,
        jobInputTemplate: {},
        catchUpPolicy: { kind: 'skip-missed' }
      })
      jobScheduleService.markFired(schedule.id, Date.now(), Date.now() + 60_000)

      const updated = jobScheduleService.update(schedule.id, { trigger: { kind: 'interval', ms: 30_000 } })

      expect(updated?.nextRun).toBeNull()
    })

    it('clears a due time when the schedule is disabled', () => {
      const schedule = jobScheduleService.create({
        type: 'agent.task',
        name: 'disable-schedule',
        trigger: baseTrigger,
        jobInputTemplate: {},
        catchUpPolicy: { kind: 'skip-missed' }
      })
      jobScheduleService.markFired(schedule.id, Date.now(), Date.now() + 60_000)

      jobScheduleService.setEnabled(schedule.id, false)

      expect(jobScheduleService.getById(schedule.id)?.nextRun).toBeNull()
    })

    it('projects legacy disabled rows with a stale due time as nextRun=null', () => {
      const schedule = jobScheduleService.create({
        type: 'agent.task',
        name: 'legacy-disabled',
        trigger: baseTrigger,
        jobInputTemplate: {},
        catchUpPolicy: { kind: 'skip-missed' }
      })
      jobScheduleService.markFired(schedule.id, Date.now(), Date.now() + 60_000)
      // Simulate a row written by a version whose disable path did not clear
      // nextRun. The production setEnabled method now enforces the invariant.
      dbh.db.update(jobScheduleTable).set({ enabled: false }).where(eq(jobScheduleTable.id, schedule.id)).run()

      expect(jobScheduleService.getById(schedule.id)?.nextRun).toBeNull()
    })
  })

  describe('monotonic updatedAt invariants', () => {
    it('advances updatedAt monotonically across touchUpdatedAtTx and every sibling writer within the same millisecond', () => {
      const frozenNow = 1_760_000_000_000
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(frozenNow)
      try {
        const created = jobScheduleService.create({
          type: 'agent.task',
          name: 'monotonic-token',
          trigger: baseTrigger,
          jobInputTemplate: {},
          catchUpPolicy: { kind: 'skip-missed' }
        })
        const readUpdatedAtMs = () =>
          dbh.db
            .select({ updatedAt: jobScheduleTable.updatedAt })
            .from(jobScheduleTable)
            .where(eq(jobScheduleTable.id, created.id))
            .get()!.updatedAt

        let prev = readUpdatedAtMs()

        // Multiple conversation touches within the same ms advance updatedAt ahead of wall-clock now
        dbh.db.transaction((tx) => {
          jobScheduleService.touchUpdatedAtTx(tx, [created.id], frozenNow)
          jobScheduleService.touchUpdatedAtTx(tx, [created.id], frozenNow)
        })
        const afterTouches = readUpdatedAtMs()
        expect(afterTouches).toBeGreaterThanOrEqual(prev + 2)
        prev = afterTouches

        // Every sibling writer in the same millisecond must advance monotonically and never regress to frozenNow
        const writers: Array<[string, () => void]> = [
          [
            'updateTx',
            () => {
              dbh.db.transaction((tx) => jobScheduleService.updateTx(tx, created.id, { name: 'monotonic-renamed' }))
            }
          ],
          [
            'setEnabledTx',
            () => {
              dbh.db.transaction((tx) => jobScheduleService.setEnabledTx(tx, created.id, false))
            }
          ],
          [
            'setMetadataTx (non-silent)',
            () => {
              dbh.db.transaction((tx) => jobScheduleService.setMetadataTx(tx, created.id, { step: 1 }))
            }
          ],
          [
            'markFiredTx',
            () => {
              dbh.db.transaction((tx) => jobScheduleService.markFiredTx(tx, created.id, frozenNow, frozenNow + 60_000))
            }
          ],
          [
            'setNextRunTx',
            () => {
              dbh.db.transaction((tx) => jobScheduleService.setNextRunTx(tx, created.id, frozenNow + 120_000))
            }
          ],
          [
            'setLastRunTx',
            () => {
              dbh.db.transaction((tx) => jobScheduleService.setLastRunTx(tx, created.id, frozenNow + 10))
            }
          ]
        ]

        for (const [label, write] of writers) {
          write()
          const next = readUpdatedAtMs()
          expect(next, `${label} must advance updatedAt monotonically`).toBeGreaterThan(prev)
          prev = next
        }

        // Silent metadata checkpoints deliberately leave updatedAt untouched
        dbh.db.transaction((tx) => jobScheduleService.setMetadataTx(tx, created.id, { step: 2 }, { silent: true }))
        expect(readUpdatedAtMs()).toBe(prev)
      } finally {
        nowSpy.mockRestore()
      }
    })
  })
})
