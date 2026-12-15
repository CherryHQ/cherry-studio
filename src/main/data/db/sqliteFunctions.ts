import { unescape as decodeUrlText } from 'node:querystring'
import { format } from 'node:url'

import type Database from 'better-sqlite3'

import { stripMarkdownFormatting } from '@main/utils/searchSnippet'
import { getKnowledgeItemDisplayTitle, type KnowledgeItemTitleSource } from '@shared/data/types/knowledge'

const MAX_SEARCH_REGEXP_CACHE_SIZE = 128

export function registerSqliteFunctions(sqlite: Database.Database): void {
  const searchRegexpCache = new Map<string, RegExp>()
  // SQLite's built-in lower() only converts ASCII letters.
  sqlite.function('unicode_lower', { deterministic: true }, (text: string) => text.toLowerCase())
  sqlite.function('search_regexp', { deterministic: true }, (pattern: string, text: string) => {
    let compiled = searchRegexpCache.get(pattern)
    if (!compiled) {
      if (searchRegexpCache.size >= MAX_SEARCH_REGEXP_CACHE_SIZE) {
        const oldestKey = searchRegexpCache.keys().next().value
        if (oldestKey !== undefined) searchRegexpCache.delete(oldestKey)
      }
      compiled = new RegExp(pattern, 'iu')
      searchRegexpCache.set(pattern, compiled)
    }
    return Number(compiled.test(stripMarkdownFormatting(text)))
  })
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
