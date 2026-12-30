/**
 * Column helper utilities for Drizzle schemas
 *
 * USAGE RULES:
 * - DO NOT manually set id, createdAt, or updatedAt - they are auto-generated
 * - Use .returning() to get inserted/updated rows instead of re-querying
 * - See db/README.md for detailed field generation rules
 *
 * TIMESTAMP SEMANTICS:
 * - `createUpdateTimestamps.createdAt` / `.updatedAt` are DB-level NOT NULL.
 *   The `$defaultFn` / `$onUpdateFn` hooks fill them at insert/update time, so
 *   application code can still omit them in `.values({...})`.
 * - `createUpdateDeleteTimestamps.deletedAt` stays nullable by design: NULL
 *   encodes "not soft-deleted". Setting it to a timestamp marks the row as
 *   soft-deleted.
 */

import { type AnySQLiteColumn, customType, index, integer, text } from 'drizzle-orm/sqlite-core'
import { v4 as uuidv4, v7 as uuidv7 } from 'uuid'

/**
 * UUID v4 primary key with auto-generation
 * Use for general purpose tables
 */
export const uuidPrimaryKey = () =>
  text()
    .primaryKey()
    .$defaultFn(() => uuidv4())

/**
 * UUID v7 primary key with auto-generation (time-ordered)
 * Use for tables with large datasets that benefit from sequential inserts
 */
export const uuidPrimaryKeyOrdered = () =>
  text()
    .primaryKey()
    .$defaultFn(() => uuidv7())

const createTimestamp = () => {
  return Date.now()
}

export const createUpdateTimestamps = {
  createdAt: integer().notNull().$defaultFn(createTimestamp),
  updatedAt: integer().notNull().$defaultFn(createTimestamp).$onUpdateFn(createTimestamp)
}

export const createUpdateDeleteTimestamps = {
  createdAt: integer().notNull().$defaultFn(createTimestamp),
  updatedAt: integer().notNull().$defaultFn(createTimestamp).$onUpdateFn(createTimestamp),
  deletedAt: integer()
}

/**
 * Fractional-indexing order key column (string score), keyed as `orderKey`.
 *
 * Spread into a sqliteTable definition so the field name is locked at the
 * type level — consumers cannot rename it to something custom, and every
 * helper that references `table.orderKey` (indexes, services/utils/orderKey.ts
 * runtime helpers, migrator helpers) can rely on the property existing.
 *
 * Usage:
 *   sqliteTable('miniapp', {
 *     appId: text('app_id').primaryKey(),
 *     ...orderKeyColumns,
 *   }, (t) => [orderKeyIndex('miniapp')(t)])
 */
export const orderKeyColumns = {
  orderKey: text('order_key').notNull()
}

/**
 * Index on the `order_key` column. Use inside the `sqliteTable` second-argument callback.
 */
export const orderKeyIndex =
  <T extends { orderKey: AnySQLiteColumn }>(tableName: string) =>
  (t: T) =>
    index(`${tableName}_order_key_idx`).on(t.orderKey)

const toSnakeCase = (value: string) => value.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)

/**
 * Composite `(scope, order_key)` index for scoped reorderable lists.
 * The scope column is referenced by its camelCase TS property (`t[scopeColumn]`);
 * only the index NAME is snake_cased for consistency with DB naming.
 *
 * Example:
 *   scopedOrderKeyIndex('user_model', 'providerId')(t)
 *   // index user_model_provider_id_order_key_idx ON user_model(provider_id, order_key)
 */
export const scopedOrderKeyIndex =
  <T extends { orderKey: AnySQLiteColumn } & Record<string, AnySQLiteColumn>>(
    tableName: string,
    scopeColumn: keyof T & string
  ) =>
  (t: T) =>
    index(`${tableName}_${toSnakeCase(scopeColumn)}_order_key_idx`).on(t[scopeColumn], t.orderKey)

/**
 * Nullable JSON-in-TEXT column whose read path tolerates empty or malformed legacy
 * text (returning `null` instead of throwing a `SyntaxError` that aborts the entire
 * query). Normal writes still serialize non-null values with `JSON.stringify`.
 */
export const safeJsonText = <T>() =>
  customType<{ data: T | null; driverData: string | null }>({
    dataType() {
      return 'text'
    },
    toDriver(value: T | null): string | null {
      return value === null ? null : JSON.stringify(value)
    },
    fromDriver(value: string | null): T | null {
      if (value === null || value === '') return null
      try {
        return JSON.parse(value) as T
      } catch {
        return null
      }
    }
  })()
