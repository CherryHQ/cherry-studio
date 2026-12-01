import type Database from 'better-sqlite3'

import { getKnowledgeItemDisplayTitle, type KnowledgeItemTitleSource } from '@shared/data/types/knowledge'

export function registerSqliteFunctions(sqlite: Database.Database): void {
  // SQLite's built-in lower() only converts ASCII letters.
  sqlite.function('unicode_lower', { deterministic: true }, (text: string) => text.toLowerCase())
  sqlite.function('search_regexp', { deterministic: true }, (pattern: string, text: string) =>
    Number(new RegExp(pattern, 'iu').test(text))
  )
  sqlite.function('knowledge_item_name', { deterministic: true }, (type: string, data: string) =>
    getKnowledgeItemDisplayTitle({ type, data: JSON.parse(data) } as KnowledgeItemTitleSource).toLowerCase()
  )
}
