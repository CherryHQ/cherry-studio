import { eq } from 'drizzle-orm'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { redactionRuleTable as rules, redactionWhitelistTable as whitelist } from '@data/db/schemas/redactionEntry'
import type { DbType } from '@data/db/types'
import {
  type RedactionCustomRule,
  type RedactionEntries,
  validateCustomRulePattern
} from '@shared/data/types/redaction'

class RedactionEntryService {
  private readonly snapshots = new WeakMap<DbType, RedactionEntries>()

  getEntries(): RedactionEntries {
    const db = application.get('DbService').getDb()
    const cached = this.snapshots.get(db)
    if (cached) return cached

    const entries = {
      customRules: db
        .select({
          id: rules.id,
          name: rules.name,
          pattern: rules.pattern,
          isRegex: rules.isRegex,
          category: rules.category,
          enabled: rules.enabled
        })
        .from(rules)
        .orderBy(rules.position)
        .all(),
      whitelist: db
        .select()
        .from(whitelist)
        .orderBy(whitelist.position)
        .all()
        .map(({ id, value, note, createdAt }) => ({ id, value, note: note ?? undefined, createdAt }))
    }
    this.snapshots.set(db, entries)
    return entries
  }

  addRule(rule: Omit<RedactionCustomRule, 'id'>): void {
    if (validateCustomRulePattern(rule.pattern, rule.isRegex)) throw new Error('Invalid redaction rule pattern')
    const db = application.get('DbService').getDb()
    db.insert(rules).values(rule).run()
    this.changed(db)
  }

  toggleRule(id: string, enabled: boolean): void {
    const db = application.get('DbService').getDb()
    if (db.update(rules).set({ enabled }).where(eq(rules.id, id)).run().changes) this.changed(db)
  }

  removeRule(id: string): void {
    const db = application.get('DbService').getDb()
    if (db.delete(rules).where(eq(rules.id, id)).run().changes) this.changed(db)
  }

  addWhitelistItem(value: string, note?: string): void {
    const db = application.get('DbService').getDb()
    const inserted = db
      .insert(whitelist)
      .values({ value, note: note?.trim() || null })
      .onConflictDoNothing({ target: whitelist.value })
      .run()
    if (inserted.changes) this.changed(db)
  }

  removeWhitelistItem(id: string): void {
    const db = application.get('DbService').getDb()
    if (db.delete(whitelist).where(eq(whitelist.id, id)).run().changes) this.changed(db)
  }

  private changed(db: DbType): void {
    this.snapshots.delete(db)
    notifyDataApiDataChange([{ endpoint: '/redaction/entries' }])
  }
}

export const redactionEntryService = new RedactionEntryService()
