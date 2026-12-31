import { unescape as decodeUrlText } from 'node:querystring'
import { format } from 'node:url'

import type Database from 'better-sqlite3'

import { stripMarkdownFormatting } from '@main/utils/searchSnippet'
import { getKnowledgeItemDisplayTitle, type KnowledgeItemTitleSource } from '@shared/data/types/knowledge'

const MAX_REGEXP_CACHE_SIZE = 256

export function registerSqliteFunctions(sqlite: Database.Database): void {
  const regexpCache = new Map<string, RegExp>()
  const getCachedRegexp = (pattern: string): RegExp => {
    const cached = regexpCache.get(pattern)
    if (cached) {
      regexpCache.delete(pattern)
      regexpCache.set(pattern, cached)
      return cached
    }
    const compiled = new RegExp(pattern, 'iu')
    if (regexpCache.size >= MAX_REGEXP_CACHE_SIZE) {
      const oldestKey = regexpCache.keys().next().value
      if (oldestKey !== undefined) regexpCache.delete(oldestKey)
    }
    regexpCache.set(pattern, compiled)
    return compiled
  }

  // SQLite's built-in lower() only converts ASCII letters.
  sqlite.function('unicode_lower', { deterministic: true }, (text: string) => text.toLowerCase())
  sqlite.function('search_regexp', { deterministic: true }, (pattern: string, text: string) => {
    const regex = getCachedRegexp(pattern)
    return Number(regex.test(text) || regex.test(stripMarkdownFormatting(text)))
  })
  sqlite.function('browser_url_search_text', { deterministic: true }, (value: string) => {
    if (!/[%+]|xn--/.test(value)) return ''
    const url = URL.parse(value)
    if (!url) return ''
    // Only the query uses "+" for spaces. A literal plus in a path or fragment stays searchable.
    const base = format(url, { unicode: true, search: false, fragment: false })
    return decodeUrlText(base + url.search.replaceAll('+', ' ') + url.hash).toLowerCase()
  })
  sqlite.function('knowledge_item_name', { deterministic: true }, (type: string, data: string) => {
    try {
      const parsed: unknown = JSON.parse(data)
      if (!parsed || typeof parsed !== 'object') return ''
      return getKnowledgeItemDisplayTitle({ type, data: parsed } as KnowledgeItemTitleSource).toLowerCase()
    } catch {
      return ''
    }
  })
}
