import type { InputRequiredResult } from '@modelcontextprotocol/server'
import { describe, expect, it } from 'vitest'

import {
  annotateAlwaysLoadMeta,
  isAlwaysLoadTool,
  prefixElicitationMessage,
  prefixInputRequiredResult,
  searchGatewayTools
} from '../metaTools'
import type { GatewayMappedTool } from '../types'

function makeMapped(
  canonicalKey: string,
  wireName: string,
  serverDisplayName: string,
  description: string
): GatewayMappedTool {
  const rawToolName = canonicalKey.split('/').pop() ?? canonicalKey
  return {
    wireName,
    descriptor: {
      canonicalKey,
      wirePrefix: serverDisplayName.toLowerCase(),
      rawToolName,
      serverDisplayName,
      displayName: rawToolName,
      target: { kind: 'skills' },
      tool: { name: rawToolName, description, inputSchema: { type: 'object', properties: { q: { type: 'string' } } } },
      providerId: 'test'
    }
  }
}

describe('metaTools', () => {
  it('annotates core always-load tools and preserves provider-set alwaysLoad flags', () => {
    const core = makeMapped('knowledge/kb_search', 'knowledge__kb_search', 'knowledge', 'Search KB')
    const coreWire = annotateAlwaysLoadMeta(core.descriptor, { ...core.descriptor.tool, name: core.wireName })
    expect(isAlwaysLoadTool(coreWire)).toBe(true)
    expect(coreWire._meta).toMatchObject({ 'anthropic/alwaysLoad': true, 'antigravity/alwaysLoad': true })

    const normal = makeMapped('ext:gh/list_issues', 'ext_gh__list_issues', 'GitHub', 'List issues')
    const normalWire = annotateAlwaysLoadMeta(normal.descriptor, { ...normal.descriptor.tool, name: normal.wireName })
    expect(isAlwaysLoadTool(normalWire)).toBe(false)

    const providerOptIn = annotateAlwaysLoadMeta(normal.descriptor, {
      ...normal.descriptor.tool,
      name: normal.wireName,
      _meta: { 'anthropic/alwaysLoad': true }
    })
    expect(isAlwaysLoadTool(providerOptIn)).toBe(true)
  })

  it('supports bilingual English stemming, Chinese unigram/bigram search, server filters, and includeSchema', () => {
    const catalog = [
      makeMapped('knowledge/kb_search', 'knowledge__kb_search', 'knowledge', '检索本地知识库文档'),
      makeMapped('ext:gh/create_issue', 'ext_gh__create_issue', 'GitHub', 'Create issues in repositories'),
      makeMapped('ext:mail/send_mail', 'ext_mail__send_mail', 'Mail', '发送邮件通知')
    ]

    const en = searchGatewayTools(catalog, { query: 'creating issue' })
    expect(en.matches[0]?.wireName).toBe('ext_gh__create_issue')

    const zh = searchGatewayTools(catalog, { query: '知识库' })
    expect(zh.matches[0]?.wireName).toBe('knowledge__kb_search')

    const filtered = searchGatewayTools(catalog, { server: 'mail', includeSchema: true })
    expect(filtered.total).toBe(1)
    expect(filtered.matches[0]?.inputSchema).toBeDefined()
  })

  it('prefixes elicitation messages and InputRequiredResult prompts without double-prefixing', () => {
    expect(prefixElicitationMessage('GitHub', 'Enter token')).toBe('[GitHub] Enter token')
    expect(prefixElicitationMessage('GitHub', '[GitHub] Enter token')).toBe('[GitHub] Enter token')
    expect(prefixElicitationMessage(undefined, 'Enter token')).toBe('Enter token')

    const inputRequired: InputRequiredResult = {
      resultType: 'input_required',
      requestState: 'state-1',
      inputRequests: {
        token: {
          method: 'elicitation/create',
          params: {
            mode: 'form',
            message: 'Provide API key',
            requestedSchema: { type: 'object', properties: {} }
          }
        }
      }
    }
    const prefixed = prefixInputRequiredResult('GitHub', inputRequired)
    const tokenReq = prefixed.inputRequests?.token
    expect(tokenReq?.method === 'elicitation/create' ? tokenReq.params.message : undefined).toBe(
      '[GitHub] Provide API key'
    )
  })

  it('guards non-finite and negative limits and handles single-character CJK queries deterministically', () => {
    const catalog = [
      makeMapped('ext:b/table_view', 'ext_b__table_view', 'B', '查询表格'),
      makeMapped('ext:a/table_edit', 'ext_a__table_edit', 'A', '编辑表格')
    ]

    for (const limit of [Number.NaN, Number.POSITIVE_INFINITY, -10]) {
      const res = searchGatewayTools(catalog, { query: '表', limit })
      expect(res.total).toBe(2)
      expect(res.matches.length).toBeGreaterThanOrEqual(1)
      expect(res.matches.map((m) => m.wireName)).toEqual(
        limit < 0 ? ['ext_a__table_edit'] : ['ext_a__table_edit', 'ext_b__table_view']
      )
    }
  })
})
