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

  it('scopes server filters to server identity without matching other servers tool names or prefix-colliding servers (#31499)', () => {
    const catalog = [
      makeMapped('ext:srv-cal/list_events', 'ext_calendar__list_events', 'Calendar', 'List calendar events'),
      makeMapped('ext:srv-cal/create_event', 'ext_calendar__create_event', 'Calendar', 'Create a calendar event'),
      makeMapped(
        'ext:srv-rep/export_calendar_report',
        'ext_reports__export_calendar_report',
        'Reports',
        'Export calendar usage report'
      ),
      makeMapped('ext:srv-rep/share_report', 'ext_reports__share_report', 'Reports', 'Share reports'),
      makeMapped(
        'ext:srv-cal-arch/archive_events',
        'ext_calendar_archive__archive_events',
        'Calendar Archive',
        'Archive old events'
      )
    ]

    // Exact server filter must return only Calendar tools, excluding Reports/export_calendar_report and Calendar Archive.
    const calendarOnly = searchGatewayTools(catalog, { server: 'Calendar' })
    expect(calendarOnly.total).toBe(2)
    expect(calendarOnly.matches.map((m) => m.wireName).sort()).toEqual([
      'ext_calendar__create_event',
      'ext_calendar__list_events'
    ])

    // Cross-server tool name query inside Calendar scope must never return Reports' export_calendar_report.
    const crossServerQuery = searchGatewayTools(catalog, {
      server: 'Calendar',
      query: 'export_calendar_report',
      limit: 1
    })
    expect(crossServerQuery.matches.every((m) => m.server === 'Calendar')).toBe(true)
    expect(crossServerQuery.matches.some((m) => m.tool === 'export_calendar_report')).toBe(false)

    // Cross-server tool name with no token overlap returns 0 matches inside Calendar scope.
    expect(searchGatewayTools(catalog, { server: 'Calendar', query: 'share_report', limit: 1 })).toEqual({
      total: 0,
      matches: []
    })

    // Substring fallback still checks only server identifiers, never tool names from Reports.
    const partialCal = searchGatewayTools(catalog, { server: 'cal' })
    expect(partialCal.matches.every((m) => m.server !== 'Reports')).toBe(true)
    expect(partialCal.matches.map((m) => m.wireName).sort()).toEqual([
      'ext_calendar__create_event',
      'ext_calendar__list_events',
      'ext_calendar_archive__archive_events'
    ])

    // Reports filter works as control and includes export_calendar_report.
    const reportsOnly = searchGatewayTools(catalog, { server: 'Reports' })
    expect(reportsOnly.total).toBe(2)
    expect(reportsOnly.matches.map((m) => m.tool).sort()).toEqual(['export_calendar_report', 'share_report'])

    // Unknown server filter returns 0 matches rather than falling back to the global catalog.
    expect(searchGatewayTools(catalog, { server: 'UnknownServer' })).toEqual({ total: 0, matches: [] })
  })
})
