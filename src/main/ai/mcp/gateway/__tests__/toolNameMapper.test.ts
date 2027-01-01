import { describe, expect, it } from 'vitest'

import { normalizeRuntimeMcpToolName } from '@cherrystudio/agent-runtime'
import { REDACTION_TOOL_NAMES } from '@main/ai/toolApproval/assistantToolNames'
import { BUILTIN_PLUGIN_TOOL_CATALOG } from '@shared/ai/builtinPluginTools'
import { unwrapCherryGatewayToolName } from '@shared/ai/tools/cherryToolIdentity'

import {
  buildExternalGatewayWirePrefix,
  computeGatewayWireToolNameBudget,
  GatewayToolNameMapper,
  MAX_GATEWAY_TOOL_WIRE_NAME_LENGTH
} from '../toolNameMapper'
import type { GatewayToolDescriptor } from '../types'

function makeDescriptor(
  overrides: Partial<GatewayToolDescriptor> & { canonicalKey: string; wirePrefix: string; rawToolName: string }
): GatewayToolDescriptor {
  return {
    serverDisplayName: overrides.wirePrefix,
    displayName: overrides.rawToolName,
    target: { kind: 'builtin', serverId: overrides.wirePrefix },
    tool: {
      name: overrides.rawToolName,
      description: 'test tool',
      inputSchema: { type: 'object', properties: {} }
    },
    providerId: 'test',
    ...overrides
  }
}

describe('GatewayToolNameMapper', () => {
  it('keeps short builtin and external tool names readable within the 44-char budget', () => {
    const mapper = new GatewayToolNameMapper()
    const mapped = mapper.rebuild([
      makeDescriptor({ canonicalKey: 'knowledge/kb_search', wirePrefix: 'knowledge', rawToolName: 'kb_search' }),
      makeDescriptor({ canonicalKey: 'automation/js', wirePrefix: 'automation', rawToolName: 'js' }),
      makeDescriptor({
        canonicalKey: 'ext:gh/list_issues',
        wirePrefix: buildExternalGatewayWirePrefix('GitHub MCP'),
        rawToolName: 'list_issues',
        serverDisplayName: 'GitHub MCP'
      })
    ])

    expect(mapped.map((item) => item.wireName)).toEqual([
      'automation__js',
      'ext_github_mcp__list_issues',
      'knowledge__kb_search'
    ])
    for (const item of mapped) {
      expect(item.wireName.length).toBeLessThanOrEqual(MAX_GATEWAY_TOOL_WIRE_NAME_LENGTH)
      expect(`mcp__cherry_studio__${item.wireName}`.length).toBeLessThanOrEqual(64)
    }
    expect(mapper.resolveDisplayInfo('ext_github_mcp__list_issues')).toMatchObject({
      serverName: 'GitHub MCP',
      toolName: 'list_issues',
      canonicalKey: 'ext:gh/list_issues'
    })
  })

  it('truncates long external names deterministically with a 6-char hash and avoids collisions', () => {
    const mapper = new GatewayToolNameMapper()
    const prefix = buildExternalGatewayWirePrefix('Enterprise GitHub Server')
    const longToolA = 'create_pull_request_review_comment_for_branch_alpha'
    const longToolB = 'create_pull_request_review_comment_for_branch_beta'

    const first = mapper.rebuild([
      makeDescriptor({
        canonicalKey: `ext:srv1/${longToolA}`,
        wirePrefix: prefix,
        rawToolName: longToolA,
        serverDisplayName: 'Enterprise GitHub Server'
      }),
      makeDescriptor({
        canonicalKey: `ext:srv1/${longToolB}`,
        wirePrefix: prefix,
        rawToolName: longToolB,
        serverDisplayName: 'Enterprise GitHub Server'
      })
    ])

    expect(first).toHaveLength(2)
    const names = first.map((item) => item.wireName)
    expect(new Set(names).size).toBe(2)
    for (const name of names) {
      expect(name.length).toBeLessThanOrEqual(MAX_GATEWAY_TOOL_WIRE_NAME_LENGTH)
      expect(name).toMatch(/_[a-f0-9]{6}$/)
    }

    const mapper2 = new GatewayToolNameMapper()
    const second = mapper2.rebuild([
      makeDescriptor({
        canonicalKey: `ext:srv1/${longToolB}`,
        wirePrefix: prefix,
        rawToolName: longToolB,
        serverDisplayName: 'Enterprise GitHub Server'
      }),
      makeDescriptor({
        canonicalKey: `ext:srv1/${longToolA}`,
        wirePrefix: prefix,
        rawToolName: longToolA,
        serverDisplayName: 'Enterprise GitHub Server'
      })
    ])
    expect(second.map((item) => item.wireName)).toEqual(names)

    const resolvedA = mapper.getByWireName(names[0])
    expect(resolvedA?.rawToolName).toBe(longToolA)
    expect(mapper.resolveDisplayInfo(names[0])).toMatchObject({
      serverName: 'Enterprise GitHub Server',
      toolName: longToolA
    })
  })

  it('keeps all built-in gateway tools unhashed and reversible inside the 35-char ACP unique-session-mcp budget', () => {
    const budget = computeGatewayWireToolNameBudget('cherry_studio_deadbeef')
    expect(budget).toBe(35)

    const descriptors: GatewayToolDescriptor[] = []
    for (const entry of BUILTIN_PLUGIN_TOOL_CATALOG) {
      const wirePrefix = entry.server.replaceAll('-', '_')
      descriptors.push(
        makeDescriptor({
          canonicalKey: `${entry.server}/${entry.tool}`,
          wirePrefix,
          rawToolName: entry.tool
        })
      )
    }
    for (const [canonicalServer, wirePrefix, tool] of [
      ['automation', 'automation', 'js'],
      ['automation', 'automation', 'reset'],
      ...REDACTION_TOOL_NAMES.map((name) => ['app', 'redaction', name] as const),
      ['skills', 'skills', 'list_skills'],
      ['skills', 'skills', 'read_skill'],
      ['skills', 'skills', 'read_skill_file'],
      ['extensions', 'extensions', 'list_mcp_skills'],
      ['extensions', 'extensions', 'load_mcp_skill'],
      ['extensions', 'extensions', 'read_mcp_skill_file']
    ] as const) {
      descriptors.push(
        makeDescriptor({
          canonicalKey: `${canonicalServer}/${tool}`,
          wirePrefix,
          rawToolName: tool
        })
      )
    }

    const mapper = new GatewayToolNameMapper(budget)
    const mapped = mapper.rebuild(descriptors)
    for (const { wireName, descriptor } of mapped) {
      expect(wireName).toBe(`${descriptor.wirePrefix}__${descriptor.rawToolName}`)
      expect(wireName.length).toBeLessThanOrEqual(budget)
      const fullUniqueName = `mcp__cherry_studio_deadbeef__${wireName}`
      expect(fullUniqueName.length).toBeLessThanOrEqual(64)
      const canonicalServer = descriptor.canonicalKey.split('/')[0]
      const normalized = normalizeRuntimeMcpToolName(fullUniqueName, 'cherry_studio_deadbeef')
      expect(normalized).toBeDefined()
      expect(unwrapCherryGatewayToolName(normalized!)).toBe(`mcp__${canonicalServer}__${descriptor.rawToolName}`)
    }
  })
})
