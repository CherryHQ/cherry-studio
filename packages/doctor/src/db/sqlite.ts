import { Database } from 'bun:sqlite'

import type { ModelRow, ProviderRow } from '../types'

export function openReadonly(path: string): Database {
  return new Database(path, { readonly: true })
}

export function openReadWrite(path: string): Database {
  return new Database(path)
}

export function quickCheck(db: Database): string {
  try {
    const rows = db.query('PRAGMA quick_check').all()
    return rows.map((row) => String(Object.values(row)[0])).join('; ')
  } catch (error) {
    return `error: ${error instanceof Error ? error.message : String(error)}`
  }
}

export function integrityCheck(db: Database): string {
  try {
    const rows = db.query('PRAGMA integrity_check').all()
    return rows.map((row) => String(Object.values(row)[0])).join('; ')
  } catch (error) {
    return `error: ${error instanceof Error ? error.message : String(error)}`
  }
}

export function listTables(db: Database): string[] {
  const rows = db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()
  return rows.map((row) => String(row.name))
}

export function tableColumns(db: Database, table: string): string[] {
  const rows = db.query(`PRAGMA table_xinfo(${quoteIdentifier(table)})`).all()
  // hidden = 2/3 marks generated columns, which cannot be written directly.
  return rows.filter((row) => Number(row.hidden ?? 0) === 0).map((row) => String(row.name))
}

export function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`
}

export function readProviders(db: Database): ProviderRow[] {
  try {
    const rows = db
      .query(
        `SELECT provider_id, preset_provider_id, name, endpoint_configs, api_keys, is_enabled, order_key
         FROM user_provider
         WHERE is_enabled = 1
         ORDER BY order_key`
      )
      .all()
    return rows.map((row) => ({
      providerId: String(row.provider_id),
      presetProviderId: row.preset_provider_id === null ? null : String(row.preset_provider_id),
      name: String(row.name ?? row.provider_id),
      endpointConfigs: parseJson(row.endpoint_configs),
      apiKeys: parseJson(row.api_keys),
      isEnabled: Number(row.is_enabled) === 1,
      orderKey: row.order_key === null ? null : String(row.order_key)
    }))
  } catch {
    return []
  }
}

export function readModels(db: Database): ModelRow[] {
  try {
    const rows = db
      .query(
        `SELECT id, provider_id, model_id, name, capabilities, context_window, pricing,
                preset_model_id, order_key
         FROM user_model
         WHERE is_enabled = 1
         ORDER BY order_key`
      )
      .all()
    return rows.map((row) => ({
      id: String(row.id),
      providerId: String(row.provider_id),
      modelId: String(row.model_id),
      name: row.name === null ? null : String(row.name),
      capabilities: parseJson(row.capabilities),
      contextWindow: row.context_window === null ? null : Number(row.context_window),
      pricing: parseJson(row.pricing),
      isUserAdded: row.preset_model_id === null,
      orderKey: row.order_key === null ? null : String(row.order_key)
    }))
  } catch {
    return []
  }
}

export function readDefaultModelId(db: Database): string | null {
  try {
    const row = db.query("SELECT value FROM preference WHERE key = 'chat.default_model_id'").get()
    if (!row) return null
    const value = parseJson<unknown>(row.value)
    return typeof value === 'string' ? value : null
  } catch {
    return null
  }
}

function parseJson<T>(value: unknown): T | null {
  if (value === null || value === undefined) return null
  if (typeof value !== 'string') return value as T
  try {
    return JSON.parse(value) as T
  } catch {
    return null
  }
}

export function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}
