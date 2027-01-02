/**
 * Translate Language Service - handles translate language CRUD
 *
 * langCode is the primary key (immutable after creation).
 */

import { and, asc, eq, inArray, or } from 'drizzle-orm'

import { application } from '@application'
import { preferenceTable } from '@data/db/schemas/preference'
import { translateHistoryTable } from '@data/db/schemas/translateHistory'
import { translateLanguageTable } from '@data/db/schemas/translateLanguage'
import { defaultHandlersFor, withSqliteErrors } from '@data/db/sqliteErrors'
import type { DbOrTx } from '@data/db/types'
import {
  storedTranslateSelectionKeys,
  type SyncTranslateLanguage,
  syncTranslateLanguage,
  translateLanguageEntityKey,
  translateLanguageSyncKey
} from '@data/preferenceSyncReferences'
import {
  discardPendingTranslateLanguageReferences,
  enqueueSyncRecord,
  findFrozenSyncEdit,
  isSyncEntityTracked,
  type PreferenceSyncState,
  readPreferenceSyncState,
  writePreferenceSyncState
} from '@data/preferenceSyncState'
import { loggerService } from '@logger'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { CreateTranslateLanguageDto, UpdateTranslateLanguageDto } from '@shared/data/api/schemas/translate'
import { parsePersistedLangCode } from '@shared/data/preference/preferenceTypes'
import type { TranslateLanguage } from '@shared/data/types/translate'

import { timestampToISO } from './utils/rowMappers'

const logger = loggerService.withContext('DataApi:TranslateLanguageService')

function rowToTranslateLanguage(row: typeof translateLanguageTable.$inferSelect): TranslateLanguage {
  return {
    langCode: parsePersistedLangCode(row.langCode),
    value: row.value,
    emoji: row.emoji,
    createdAt: timestampToISO(row.createdAt),
    updatedAt: timestampToISO(row.updatedAt)
  }
}

export class TranslateLanguageService {
  private syncBinding?: string

  bindTranslateLanguageSync(binding: string): () => void {
    if (this.syncBinding) throw new Error('Translate language sync is already bound')
    this.syncBinding = binding
    return () => {
      this.syncBinding = undefined
    }
  }

  private captureSyncTx(
    tx: DbOrTx,
    langCode: string,
    row: typeof translateLanguageTable.$inferSelect | null,
    creating = false
  ): void {
    if (!this.syncBinding) return
    const key = translateLanguageEntityKey(langCode)
    if (!translateLanguageSyncKey.safeParse(key).success) return
    const state = readPreferenceSyncState(tx, this.syncBinding)
    const membership = state.translateLanguages[key]
    if (state.heldTranslateLanguages[key] || (!creating && !isSyncEntityTracked(membership))) return
    const record = syncTranslateLanguage.safeParse({ key, value: row ? { value: row.value, emoji: row.emoji } : null })
    if (record.success && (row || membership !== 'importing' || findFrozenSyncEdit(state, key))) {
      state.translateLanguages[key] = row ? (membership === 'importing' ? 'importing' : 'linked') : 'removed'
      enqueueSyncRecord(state, record.data)
    } else {
      state.translateLanguages[key] = 'removed'
      delete state.pending[key]
    }
    if (!row || !record.success) discardPendingTranslateLanguageReferences(state, langCode)
    writePreferenceSyncState(tx, state)
  }

  listLanguageImportCandidatesTx(tx: DbOrTx, state: PreferenceSyncState): SyncTranslateLanguage[] {
    return tx
      .select()
      .from(translateLanguageTable)
      .orderBy(asc(translateLanguageTable.createdAt))
      .all()
      .flatMap(({ langCode, value, emoji }) => {
        const key = translateLanguageEntityKey(langCode)
        if (state.translateLanguages[key] || state.heldTranslateLanguages[key] || state.revisions[key]) return []
        const record = syncTranslateLanguage.safeParse({ key, value: { value, emoji } })
        return record.success ? [record.data] : []
      })
  }

  private hasLocalReferencesTx(tx: DbOrTx, langCode: string): boolean {
    const history = tx
      .select({ id: translateHistoryTable.id })
      .from(translateHistoryTable)
      .where(or(eq(translateHistoryTable.sourceLanguage, langCode), eq(translateHistoryTable.targetLanguage, langCode)))
      .get()
    return (
      Boolean(history) ||
      tx
        .select({ value: preferenceTable.value })
        .from(preferenceTable)
        .where(and(eq(preferenceTable.scope, 'default'), inArray(preferenceTable.key, storedTranslateSelectionKeys)))
        .all()
        .some(({ value }) => value === langCode || (Array.isArray(value) && value.includes(langCode)))
    )
  }

  applyTranslateLanguageSyncTx(
    tx: DbOrTx,
    state: PreferenceSyncState,
    record: SyncTranslateLanguage
  ): string | undefined {
    const { key, value } = record
    const langCode = key.slice('translate_language/'.length)
    const condition = eq(translateLanguageTable.langCode, langCode)
    const existing = tx.select().from(translateLanguageTable).where(condition).get()
    const wasLinked = state.translateLanguages[key] === 'linked'

    if (state.heldTranslateLanguages[key]) {
      state.heldTranslateLanguages[key] = record
      return
    }

    if (!value) {
      state.translateLanguages[key] = 'removed'
      delete state.heldTranslateLanguages[key]
      // Keep language metadata required by local translation history or preferences.
      if (!wasLinked || !existing || this.hasLocalReferencesTx(tx, langCode)) return
      tx.delete(translateLanguageTable).where(condition).run()
      return langCode
    }

    const equal = existing?.value === value.value && existing.emoji === value.emoji
    if (existing && !wasLinked && !equal) {
      state.heldTranslateLanguages[key] = record
      return
    }

    state.translateLanguages[key] = 'linked'
    delete state.heldTranslateLanguages[key]
    if (equal) return
    if (existing) tx.update(translateLanguageTable).set(value).where(condition).run()
    else
      tx.insert(translateLanguageTable)
        .values({ ...value, langCode })
        .run()
    return langCode
  }

  list(): TranslateLanguage[] {
    const db = application.get('DbService').getDb()
    const rows = db.select().from(translateLanguageTable).orderBy(asc(translateLanguageTable.createdAt)).all()
    return rows.map(rowToTranslateLanguage)
  }

  getByLangCode(langCode: string): TranslateLanguage {
    const db = application.get('DbService').getDb()
    const [row] = db
      .select()
      .from(translateLanguageTable)
      .where(eq(translateLanguageTable.langCode, langCode))
      .limit(1)
      .all()

    if (!row) {
      throw DataApiErrorFactory.notFound('TranslateLanguage', langCode)
    }

    return rowToTranslateLanguage(row)
  }

  create(dto: CreateTranslateLanguageDto): TranslateLanguage {
    const langCode = parsePersistedLangCode(dto.langCode.toLowerCase())
    const row = application.get('DbService').withWriteTx((tx) => {
      const inserted = withSqliteErrors(
        () =>
          tx
            .insert(translateLanguageTable)
            .values({
              langCode,
              value: dto.value,
              emoji: dto.emoji
            })
            .returning()
            .get(),
        defaultHandlersFor('TranslateLanguage', langCode)
      )
      if (!inserted) {
        throw DataApiErrorFactory.database(new Error('Insert did not return a row'), 'create translate language')
      }
      this.captureSyncTx(tx, langCode, inserted, true)
      return inserted
    })

    logger.info('Created translate language', { langCode })
    return rowToTranslateLanguage(row)
  }

  update(langCode: string, dto: UpdateTranslateLanguageDto): TranslateLanguage {
    return application.get('DbService').withWriteTx((tx) => {
      const [current] = tx
        .select()
        .from(translateLanguageTable)
        .where(eq(translateLanguageTable.langCode, langCode))
        .limit(1)
        .all()

      if (!current) {
        throw DataApiErrorFactory.notFound('TranslateLanguage', langCode)
      }

      const updates: Partial<typeof translateLanguageTable.$inferInsert> = {}
      if (dto.value !== undefined) updates.value = dto.value
      if (dto.emoji !== undefined) updates.emoji = dto.emoji

      if (Object.keys(updates).length === 0) {
        return rowToTranslateLanguage(current)
      }

      const [row] = tx
        .update(translateLanguageTable)
        .set(updates)
        .where(eq(translateLanguageTable.langCode, langCode))
        .returning()
        .all()

      if (!row) {
        throw DataApiErrorFactory.notFound('TranslateLanguage', langCode)
      }
      if (row.value !== current.value || row.emoji !== current.emoji) this.captureSyncTx(tx, langCode, row)

      logger.info('Updated translate language', { langCode, changes: Object.keys(dto) })
      return rowToTranslateLanguage(row)
    })
  }

  delete(langCode: string): void {
    application.get('DbService').withWriteTx((tx) => {
      const [row] = tx
        .select()
        .from(translateLanguageTable)
        .where(eq(translateLanguageTable.langCode, langCode))
        .limit(1)
        .all()

      if (!row) {
        throw DataApiErrorFactory.notFound('TranslateLanguage', langCode)
      }

      tx.delete(translateLanguageTable).where(eq(translateLanguageTable.langCode, langCode)).run()
      this.captureSyncTx(tx, langCode, null)
    })

    logger.info('Deleted translate language', { langCode })
  }
}

export const translateLanguageService = new TranslateLanguageService()
