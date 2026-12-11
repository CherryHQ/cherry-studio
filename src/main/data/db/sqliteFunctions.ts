import { unescape as decodeUrlText } from 'node:querystring'
import { format } from 'node:url'

import type Database from 'better-sqlite3'

import { stripMarkdownFormatting } from '@main/utils/searchSnippet'
import { getKnowledgeItemDisplayTitle, type KnowledgeItemTitleSource } from '@shared/data/types/knowledge'

export function registerSqliteFunctions(sqlite: Database.Database): void {
  // SQLite's built-in lower() only converts ASCII letters.
  sqlite.function('unicode_lower', { deterministic: true }, (text: string) => text.toLowerCase())
  sqlite.function('search_regexp', { deterministic: true }, (pattern: string, text: string) =>
    Number(new RegExp(pattern, 'iu').test(stripMarkdownFormatting(text)))
  )
  sqlite.function('browser_url_search_text', { deterministic: true }, (value: string) => {
    if (!/[%+]|xn--/.test(value)) return ''
    const url = URL.parse(value)
    if (!url) return ''
    // Only the query uses "+" for spaces. A literal plus in a path or fragment stays searchable.
    const base = format(url, { unicode: true, search: false, fragment: false })
    return decodeUrlText(base + url.search.replaceAll('+', ' ') + url.hash).toLowerCase()
  })
  sqlite.function('knowledge_item_name', { deterministic: true }, (type: string, data: string) =>
    getKnowledgeItemDisplayTitle({ type, data: JSON.parse(data) } as KnowledgeItemTitleSource).toLowerCase()
  )
}
