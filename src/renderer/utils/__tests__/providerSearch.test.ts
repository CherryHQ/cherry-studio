import { describe, expect, it } from 'vitest'

import {
  matchesProviderKeywords,
  matchesProviderQuery,
  matchesProviderSearchText,
  normalizeProviderSearchText,
  splitProviderQuery
} from '../providerSearch'

describe('providerSearch', () => {
  it('normalizes case, NFKC width, whitespace, and punctuation', () => {
    expect(normalizeProviderSearchText('千问 AI 平台')).toBe('千问ai平台')
    expect(normalizeProviderSearchText('Ｑｗｅｎ  Token-Plan')).toBe('qwentokenplan')
    expect(normalizeProviderSearchText('New API / new-api')).toBe('newapinewapi')
  })

  it('matches whitespace, punctuation, and full-width differences', () => {
    expect(matchesProviderSearchText('千问 AI 平台 dashscope', '千问AI平台')).toBe(true)
    expect(matchesProviderSearchText('New API new-api', 'newapi')).toBe(true)
    expect(matchesProviderSearchText('Qwen Token Plan qwen-token-plan', 'qwentokenplan')).toBe(true)
    expect(matchesProviderSearchText('Qwen Cloud qwencloud', 'ＱｗｅｎCloud')).toBe(true)
    expect(matchesProviderSearchText('豆包（火山引擎 Ark）', '豆包火山引擎')).toBe(true)
  })

  it('keeps raw substring and pinyin-initial matches', () => {
    expect(matchesProviderSearchText('千问 AI 平台', '千问')).toBe(true)
    expect(matchesProviderSearchText('知识库', 'zsk')).toBe(true)
    expect(matchesProviderSearchText('知识 库', 'zsk')).toBe(false)
  })

  it('distinguishes empty, whitespace-only, and punctuation-only keywords', () => {
    expect(matchesProviderSearchText('openai', '')).toBe(true)
    expect(matchesProviderSearchText('openai', '   ')).toBe(false)
    expect(matchesProviderSearchText('openai', '---')).toBe(false)
    expect(matchesProviderSearchText('openai', '.')).toBe(false)
    expect(matchesProviderSearchText('-', '-')).toBe(false)

    expect(matchesProviderKeywords('openai', [])).toBe(true)
    expect(matchesProviderQuery('openai', '   ')).toBe(true)
    expect(matchesProviderQuery('openai', '.')).toBe(false)
    expect(matchesProviderQuery('qwen-token-plan', '-')).toBe(false)
  })

  it('splits keywords on whitespace and requires every keyword', () => {
    expect(splitProviderQuery('  千问   AI\t平台 ')).toEqual(['千问', 'ai', '平台'])
    expect(matchesProviderKeywords('千问 AI 平台 dashscope', ['平台', '千问'])).toBe(true)
    expect(matchesProviderKeywords('千问 AI 平台 dashscope', ['千问', 'missing'])).toBe(false)
    expect(matchesProviderQuery('New API new-api', 'newapi')).toBe(true)
  })

  it('ignores punctuation separators in meaningful multi-keyword queries', () => {
    const searchText = 'Qianwen AI platform - CN dashscope'
    expect(matchesProviderQuery(searchText, 'Qianwen AI platform - CN')).toBe(true)
    expect(matchesProviderQuery(searchText, 'QianwenAIplatformCN')).toBe(true)
    expect(matchesProviderQuery(searchText, '-')).toBe(false)
    expect(matchesProviderKeywords(searchText.toLowerCase(), ['qianwen', 'ai', 'platform', '-', 'cn'])).toBe(true)

    const czechSearchText = 'Platforma Qianwen AI – CN dashscope'
    expect(matchesProviderQuery(czechSearchText, 'Platforma Qianwen AI – CN')).toBe(true)
    expect(matchesProviderKeywords('openai', ['', '   '])).toBe(false)
    expect(matchesProviderKeywords('openai', ['', ''])).toBe(true)
  })
})
