import type { InputRequiredResult, Tool } from '@modelcontextprotocol/server'
import { describe, expect, it } from 'vitest'

import { claudeCli } from '@cherrystudio/agent-runtime-claude-code/cli'
import { codexCli } from '@cherrystudio/agent-runtime-codex/cli'
import { cursorPreset } from '@cherrystudio/agent-runtime-cursor/cli'
import { openCodeCli } from '@cherrystudio/agent-runtime-opencode-acp/cli'
import { qwenCli } from '@cherrystudio/agent-runtime-qwen-acp/cli'

import {
  annotateAlwaysLoadMeta,
  buildGatewayCodemodeInstructions,
  buildGatewayDiscoveryCatalog,
  isAlwaysLoadTool,
  prefixElicitationMessage,
  prefixInputRequiredResult,
  resolveGatewayCapabilityTier,
  searchGatewayTools
} from '../metaTools'
import type { GatewayMappedTool } from '../types'

function makeMapped(
  canonicalKey: string,
  wireName: string,
  serverDisplayName: string,
  description: string,
  options: { wirePrefix?: string; inputSchema?: Tool['inputSchema'] } = {}
): GatewayMappedTool {
  const rawToolName = canonicalKey.split('/').pop() ?? canonicalKey
  return {
    wireName,
    descriptor: {
      canonicalKey,
      wirePrefix: options.wirePrefix ?? serverDisplayName.toLowerCase(),
      rawToolName,
      serverDisplayName,
      displayName: rawToolName,
      target: { kind: 'skills' },
      tool: {
        name: rawToolName,
        description,
        inputSchema: options.inputSchema ?? { type: 'object', properties: { q: { type: 'string' } } }
      },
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

  it('ranks with pi-codemode BM25 over names, descriptions, and $ref input schemas, and returns TypeScript signatures', async () => {
    const catalog = [
      makeMapped('knowledge/kb_search', 'knowledge__kb_search', 'knowledge', '检索本地知识库文档'),
      makeMapped('ext:gh/create_issue', 'ext_gh__create_issue', 'GitHub', 'Create issues in repositories', {
        wirePrefix: 'ext_gh',
        inputSchema: {
          type: 'object',
          properties: {
            title: { type: 'string', description: 'Issue headline' },
            labels: { $ref: '#/$defs/LabelList' }
          },
          required: ['title'],
          $defs: {
            LabelList: {
              type: 'array',
              description: 'Triage taxonomy tags',
              items: { type: 'string' }
            }
          }
        }
      }),
      makeMapped('ext:mail/send_mail', 'ext_mail__send_mail', 'Mail', '发送邮件通知', { wirePrefix: 'ext_mail' })
    ]

    const en = await searchGatewayTools(catalog, { query: 'creating issue' })
    expect(en.matches[0]?.wireName).toBe('ext_gh__create_issue')
    expect(en.matches[0]?.signature).toContain('ext_gh__create_issue(')
    expect(en.matches[0]?.signature).toContain('title: string')
    expect(en.matches[0]?.namespace).toBe('ext_gh')

    // Matches parameter description resolved through local $ref.
    const byParamRef = await searchGatewayTools(catalog, { query: 'taxonomy' })
    expect(byParamRef.matches[0]?.wireName).toBe('ext_gh__create_issue')

    const zh = await searchGatewayTools(catalog, { query: '知识库' })
    expect(zh.matches[0]?.wireName).toBe('knowledge__kb_search')

    const filtered = await searchGatewayTools(catalog, { server: 'mail', includeSchema: true })
    expect(filtered.total).toBe(1)
    expect(filtered.matches[0]?.inputSchema).toBeDefined()

    const byNamespace = await searchGatewayTools(catalog, { namespace: 'gh' })
    expect(byNamespace.total).toBe(1)
    expect(byNamespace.matches[0]?.wireName).toBe('ext_gh__create_issue')
  })

  it('builds discovery catalogs with namespace aliases, instructions, and compact codemode instructions', async () => {
    const mapped = [
      makeMapped('ext:gh/list_prs', 'ext_github__list_prs', 'GitHub', 'List pull requests', {
        wirePrefix: 'ext_github'
      }),
      makeMapped('knowledge/kb_search', 'knowledge__kb_search', 'knowledge', 'Search knowledge base', {
        wirePrefix: 'knowledge'
      })
    ]
    const sections = [{ label: 'GitHub', text: 'Always pass owner and repo.' }]

    const catalog = buildGatewayDiscoveryCatalog(mapped, sections)
    const ghNs = catalog.namespaces.find((ns) => ns.name === 'ext_github')
    expect(ghNs).toMatchObject({
      name: 'ext_github',
      description: 'GitHub',
      instructions: 'Always pass owner and repo.'
    })
    expect(ghNs?.aliases).toEqual(expect.arrayContaining(['GitHub', 'github']))

    const instructions = await buildGatewayCodemodeInstructions(mapped, sections)
    expect(instructions).toContain('ext_github')
    expect(instructions).toContain('api("<namespace>")')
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

  it('guards non-finite and negative limits and handles single-character CJK queries deterministically', async () => {
    const catalog = [
      makeMapped('ext:b/table_view', 'ext_b__table_view', 'B', '查询表格'),
      makeMapped('ext:a/table_edit', 'ext_a__table_edit', 'A', '编辑表格')
    ]

    for (const limit of [Number.NaN, Number.POSITIVE_INFINITY, -10]) {
      const res = await searchGatewayTools(catalog, { query: '表', limit })
      expect(res.total).toBe(2)
      expect(res.matches.length).toBeGreaterThanOrEqual(1)
      expect(res.matches.map((m) => m.wireName)).toEqual(
        limit < 0 ? ['ext_a__table_edit'] : ['ext_a__table_edit', 'ext_b__table_view']
      )
    }
  })

  it('derives gateway capabilityTier from runtime mcpToolDiscovery declarations', () => {
    expect(resolveGatewayCapabilityTier(undefined)).toBe('on-demand')
    expect(resolveGatewayCapabilityTier({ id: 'custom' })).toBe('on-demand')
    expect(resolveGatewayCapabilityTier({ mcpToolDiscovery: undefined })).toBe('on-demand')
    expect(resolveGatewayCapabilityTier({ mcpToolDiscovery: {} })).toBe('on-demand')
    expect(resolveGatewayCapabilityTier({ mcpToolDiscovery: { nativeCodemode: true } })).toBe('flat')
    expect(resolveGatewayCapabilityTier({ mcpToolDiscovery: { nativeCodemode: true, nativeToolSearch: true } })).toBe(
      'flat'
    )
    expect(
      resolveGatewayCapabilityTier({ mcpToolDiscovery: { nativeCodemode: true } }, { nativeToolSearchDisabled: true })
    ).toBe('flat')
    expect(resolveGatewayCapabilityTier({ mcpToolDiscovery: { nativeToolSearch: true } })).toBe('native-ts')
    expect(
      resolveGatewayCapabilityTier({ mcpToolDiscovery: { nativeToolSearch: true } }, { nativeToolSearchDisabled: true })
    ).toBe('on-demand')

    // Verify real harness preset declarations in @cherrystudio/agent-runtime-* packages.
    expect(resolveGatewayCapabilityTier(openCodeCli)).toBe('flat')
    expect(resolveGatewayCapabilityTier(claudeCli)).toBe('native-ts')
    expect(resolveGatewayCapabilityTier(claudeCli, { nativeToolSearchDisabled: true })).toBe('on-demand')
    expect(resolveGatewayCapabilityTier(qwenCli)).toBe('native-ts')
    expect(resolveGatewayCapabilityTier(codexCli)).toBe('on-demand')
    expect(resolveGatewayCapabilityTier(cursorPreset)).toBe('on-demand')
  })
})
