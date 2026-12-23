import { describe, expect, it } from 'vitest'

import { buildFunctionCallToolName } from '@shared/ai/tools/mcpToolName'

import { buildPiMcpToolName, isPiToolDisabled, resolvePiDisabledTools } from './piMcpExtension'
import { resolvePiToolCallForm } from './piToolCallForm'

const call = (disabled: string[], toolSearchLoadsMcp: boolean) => {
  const form = resolvePiToolCallForm(new Set(disabled), { toolSearchLoadsMcp, allowsTool: () => true })
  return form && `${form.referenceTool('workspace', 'agent_create')} ${form.toolCallHint}`
}

// Catches guidance that sends the model to a discovery tool the session does not have active.
describe('resolvePiToolCallForm', () => {
  it.each([
    ['Pi', false],
    ['Pi Durable', true]
  ])('calls Cherry tools from a codemode script on %s while codemode is on', (_runtime, toolSearchLoadsMcp) => {
    const text = call([], toolSearchLoadsMcp)

    expect(text).toContain('`await tools.mcp__workspace__agent_create({ ... })`')
    expect(text).toContain('codemode')
    expect(text).not.toContain('tool_search')
  })

  it('loads Cherry tools with tool_search on Pi Durable once codemode is disabled', () => {
    const text = call(['codemode'], true)

    expect(text).toContain('`mcp__workspace__agent_create`')
    expect(text).toContain('tool_search')
    expect(text).not.toContain('codemode')
  })

  it.each(['mcp__workspace__agent_create', 'mcp__cherry-tools__agent_create', 'mcp__cherry_tools__agent_create'])(
    'omits the disabled MCP tool for stored identifier %s',
    (disabled) => {
      const form = resolvePiToolCallForm(new Set([disabled]), { toolSearchLoadsMcp: true, allowsTool: () => true })
      expect(form?.referenceTool('workspace', 'agent_create')).toBeUndefined()
      expect(form?.referenceTool('files', 'report_artifacts')).toContain('report_artifacts')
    }
  )

  it('omits dependent reads from guidance for the Pi spelling of the Search switch', () => {
    const form = resolvePiToolCallForm(new Set(['mcp__cherry_tools__kb_search']), {
      toolSearchLoadsMcp: true,
      allowsTool: () => true
    })
    expect(form?.referenceTool('knowledge', 'kb_read')).toBeUndefined()
    expect(form?.referenceTool('knowledge', 'kb_manage')).toBeDefined()
  })

  it('matches the bound server wildcard even with separators in a tool name', () => {
    const tool = { serverName: 'Docs', serverId: 'docs', name: 'report__list' }
    const wire = buildPiMcpToolName(tool.serverId, tool.name)
    expect(isPiToolDisabled(new Set(['mcp__docs__*']), wire, tool)).toBe(true)
    expect(isPiToolDisabled(new Set(['mcp__docs__report__*']), wire, tool)).toBe(false)
  })

  it.each(['kb_search', 'kb_list', 'kb_read'])('follows the Search switch for Cherry %s only', (name) => {
    const searchOff = new Set(['mcp__cherry-tools__kb_search'])
    const cherryName = buildPiMcpToolName('knowledge', name)
    const cherryTool = { serverName: 'knowledge', serverId: 'knowledge', name }
    expect(isPiToolDisabled(searchOff, cherryName, cherryTool)).toBe(true)
    expect(
      isPiToolDisabled(searchOff, buildPiMcpToolName('another-server', name), {
        ...cherryTool,
        serverId: 'another-server'
      })
    ).toBe(false)
    expect(isPiToolDisabled(new Set(['mcp__knowledge__kb_manage']), cherryName, cherryTool)).toBe(false)
    expect(isPiToolDisabled(new Set(), cherryName, cherryTool)).toBe(false)
  })

  it.each([
    'mcp__*',
    'mcp__web-search',
    'mcp__web_search__*',
    'mcp__cherry-tools',
    'mcp__cherry_tools__*',
    'mcp__cherryTools__*',
    'mcp__cherryTools__webSearch'
  ])('removes %s from Pi discovery and call guidance', (rule) => {
    const tool = { serverName: 'web-search', name: 'web_search' }
    const wire = buildPiMcpToolName(tool.serverName, tool.name)
    const disabled = resolvePiDisabledTools([rule], new Map([[wire, tool]]))
    expect(isPiToolDisabled(disabled, wire, tool)).toBe(true)
    const form = resolvePiToolCallForm(disabled, { toolSearchLoadsMcp: true, allowsTool: () => true })
    expect(form?.referenceTool(tool.serverName, tool.name)).toBeUndefined()
    expect(isPiToolDisabled(disabled, 'bash')).toBe(false)
  })

  it('keeps Manage Knowledge controlled by its own switch', () => {
    const name = 'kb_manage'
    const tool = { serverName: 'knowledge', name }
    const runtimeName = buildPiMcpToolName(tool.serverName, name)
    expect(isPiToolDisabled(new Set(['mcp__knowledge__kb_search']), runtimeName, tool)).toBe(false)
    expect(isPiToolDisabled(new Set(['mcp__knowledge__kb_manage']), runtimeName, tool)).toBe(true)
  })

  it('keeps migrated legacy-dsh MCP tool exclusions disabled in Pi Durable', () => {
    const tool = { serverName: 'my-server', serverId: 'srv-1', name: 'run_query' }
    const runtimeName = buildPiMcpToolName(tool.serverName, tool.name)
    expect(isPiToolDisabled(new Set(['legacy-dsh:mcp__srv-1__run_query']), runtimeName, tool)).toBe(true)
    expect(isPiToolDisabled(new Set(['legacy-dsh:mcp__my-server__run_query']), runtimeName, tool)).toBe(true)
    expect(isPiToolDisabled(new Set([`legacy-dsh:${runtimeName}`]), runtimeName, tool)).toBe(true)
    expect(isPiToolDisabled(new Set(['legacy-dsh:mcp__other__run_query']), runtimeName, tool)).toBe(false)
  })

  it('keeps a stored UUID runtime-name exclusion disabled after the readable rename', () => {
    const serverId = 'd9f15cd1-db0b-435a-9237-ce33999e6880'
    const tool = { serverName: 'codegraph', serverId, name: 'ping' }
    const runtimeName = buildPiMcpToolName(tool.serverName, tool.name, false, serverId)
    // Both the literal-id form and Pi's sanitized pre-rename runtime form stay disabled.
    expect(isPiToolDisabled(new Set([`mcp__${serverId}__ping`]), runtimeName, tool)).toBe(true)
    expect(isPiToolDisabled(new Set(['mcp__d9f15cd1_db0b_435a_9237_ce33999e6880__ping']), runtimeName, tool)).toBe(true)
    expect(isPiToolDisabled(new Set(['mcp__d9f15cd1_db0b_435a_9237_ce33999e6880__pong']), runtimeName, tool)).toBe(
      false
    )
  })

  // Catches a hash-suffixed pre-rename exclusion (sanitized-name collision) re-enabling
  // after the readable rename because only the unsuffixed alias was reconstructed.
  it('keeps a hash-suffixed UUID runtime-name exclusion disabled after the readable rename', () => {
    const serverId = 'd9f15cd1-db0b-435a-9237-ce33999e6880'
    const tool = { serverName: 'crm', serverId, name: 'sync-write' }
    const runtimeName = buildPiMcpToolName(tool.serverName, tool.name, true, serverId)
    // Literal pre-rename stored forms (sanitized name + id/tool hash), not rebuilt names.
    const legacyHashed = 'mcp__d9f15cd1_db0b_435a_9237_ce33999e6880__sync_write_ae8965c3'
    const namesakeHashed = 'mcp__d9f15cd1_db0b_435a_9237_ce33999e6880__sync_write_60b610f8'
    expect(isPiToolDisabled(new Set([legacyHashed]), runtimeName, tool)).toBe(true)
    expect(isPiToolDisabled(new Set([`legacy-dsh:${legacyHashed}`]), runtimeName, tool)).toBe(true)
    // The colliding namesake's hash form must not disable this tool.
    expect(isPiToolDisabled(new Set([namesakeHashed]), runtimeName, tool)).toBe(false)
  })

  // Catches the old-alias rebuild using the new shrink-the-server format instead of the
  // pre-rename truncate-to-55-plus-hash format, so a long-name exclusion stops applying.
  it('keeps a truncated UUID runtime-name exclusion disabled after the readable rename', () => {
    const serverId = 'd9f15cd1-db0b-435a-9237-ce33999e6880'
    const tool = { serverName: 'filesystem', serverId, name: 'list_allowed_directories' }
    const runtimeName = buildPiMcpToolName(tool.serverName, tool.name, false, serverId)
    // Literal pre-rename stored form: sanitized name truncated to 55 chars + id/tool hash.
    const legacyTruncated = 'mcp__d9f15cd1_db0b_435a_9237_ce33999e6880__list_allowed_5f1d089a'
    expect(isPiToolDisabled(new Set([legacyTruncated]), runtimeName, tool)).toBe(true)
    expect(isPiToolDisabled(new Set([`legacy-dsh:${legacyTruncated}`]), runtimeName, tool)).toBe(true)
    const other = { ...tool, name: 'list_allowed_directory' }
    expect(isPiToolDisabled(new Set([legacyTruncated]), runtimeName, other)).toBe(false)
  })

  // Catches a pre-rename function-call exclusion (camel-cased UUID segment) re-enabling
  // after the readable rename because only the readable alias was reconstructed.
  it('keeps a UUID function-call exclusion disabled after the readable rename', () => {
    const serverId = 'd9f15cd1-db0b-435a-9237-ce33999e6880'
    const tool = { serverName: 'crm', serverId, name: 'sync_write' }
    const runtimeName = buildPiMcpToolName(tool.serverName, tool.name, false, serverId)
    const legacyFunctionCall = buildFunctionCallToolName(serverId, 'sync_write')
    expect(isPiToolDisabled(new Set([legacyFunctionCall]), runtimeName, tool)).toBe(true)
    expect(isPiToolDisabled(new Set([`legacy-dsh:${legacyFunctionCall}`]), runtimeName, tool)).toBe(true)
    const otherFunctionCall = buildFunctionCallToolName('11111111-1111-4111-8111-111111111111', 'sync_write')
    expect(isPiToolDisabled(new Set([otherFunctionCall]), runtimeName, tool)).toBe(false)
  })

  // Catches a long server name truncating the tool segment out of the 64-char Pi name.
  it('keeps the full tool name when the server name is long', () => {
    const name = buildPiMcpToolName('@modelcontextprotocol/server-filesystem', 'read_multiple_files', false, 'srv-1')
    expect(name).toContain('__read_multiple_files_')
    expect(name.length).toBeLessThanOrEqual(64)
    const longer = buildPiMcpToolName('x'.repeat(48), 'read_multiple_files', false, 'srv-1')
    expect(longer).toContain('__read_multiple_files_')
    expect(longer.length).toBeLessThanOrEqual(64)
  })

  // Catches same-prefix overlong tools collapsing to one truncated, indistinguishable stub.
  it('keeps same-prefix overlong tools distinguishable', () => {
    const prefix = 'a'.repeat(60)
    const first = buildPiMcpToolName('srv', `${prefix}_alpha`, false, 'srv-1')
    const second = buildPiMcpToolName('srv', `${prefix}_omega`, false, 'srv-1')
    expect(first).not.toBe(second)
    expect(first).toContain('alpha')
    expect(second).toContain('omega')
    expect(first.length).toBeLessThanOrEqual(64)
    expect(second.length).toBeLessThanOrEqual(64)
  })

  it('resolves a migrated exclusion by stable server ID after its display name changes', () => {
    const tool = { serverName: 'Renamed server', serverId: 'srv-1', name: 'run_query' }
    const runtimeName = buildPiMcpToolName(tool.serverId, tool.name)
    const disabled = resolvePiDisabledTools(['legacy-dsh:mcp__srv-1__run_query'], new Map([[runtimeName, tool]]))
    expect(disabled.has(runtimeName)).toBe(true)
  })

  it('requires reconfiguration when a legacy alias matches multiple live tools', () => {
    const catalog = new Map([
      ['mcp__srv_1__run_query', { serverName: 'Shared alias', serverId: 'srv-1', name: 'run_query' }],
      ['mcp__srv_2__run_query', { serverName: 'Shared alias', serverId: 'srv-2', name: 'run_query' }]
    ])
    expect(() => resolvePiDisabledTools(['legacy-dsh:mcp__Shared alias__run_query'], catalog)).toThrow()
  })

  it.each([
    ['Pi without codemode, whose tool_search cannot load MCP tools', ['codemode'], false],
    ['Pi Durable without codemode or tool_search', ['codemode', 'tool_search'], true]
  ])('names no call form for %s', (_case, disabled, toolSearchLoadsMcp) => {
    expect(call(disabled, toolSearchLoadsMcp)).toBeUndefined()
  })
})
