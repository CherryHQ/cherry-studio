import { describe, expect, it } from 'vitest'

import {
  buildRawMcpToolName,
  canonicalizeCherryMcpToolName,
  CHERRY_MCP_SERVER,
  extractCherryGatewayWireToolName,
  getAutomationReplToolKind,
  isAgentMcpToolDisabled,
  isCherryMcpServer,
  isFileMutationToolName,
  isKnownCherryMcpServer,
  isMetaToolName,
  isSubagentToolName,
  LEGACY_CHERRY_MCP_SERVER,
  matchesCherryServer,
  normalizeCherryMcpServerId,
  stripCherryBuiltinPrefixes,
  unwrapCherryGatewayToolName
} from '../cherryToolIdentity'

describe('cherryToolIdentity', () => {
  it('normalizes Pi underscore-sanitized active and legacy Cherry MCP server IDs back to hyphenated IDs', () => {
    expect(normalizeCherryMcpServerId('web_search')).toBe(CHERRY_MCP_SERVER.WEB_SEARCH)
    expect(normalizeCherryMcpServerId('image_generation')).toBe(CHERRY_MCP_SERVER.IMAGE_GENERATION)
    expect(normalizeCherryMcpServerId('gen_ui')).toBe(CHERRY_MCP_SERVER.GEN_UI)
    expect(normalizeCherryMcpServerId('cherry_tools')).toBe(LEGACY_CHERRY_MCP_SERVER.CHERRY_TOOLS)
    expect(normalizeCherryMcpServerId('agent_memory')).toBe(LEGACY_CHERRY_MCP_SERVER.AGENT_MEMORY)
    expect(normalizeCherryMcpServerId('custom-server')).toBe('custom-server')
    expect(normalizeCherryMcpServerId(undefined)).toBeUndefined()

    expect(isCherryMcpServer('web-search')).toBe(true)
    expect(isCherryMcpServer('web_search')).toBe(true)
    expect(isCherryMcpServer('cherry-tools')).toBe(false)
    expect(isKnownCherryMcpServer('cherry-tools')).toBe(true)
    expect(isKnownCherryMcpServer('assistant_files')).toBe(true)
    expect(isKnownCherryMcpServer('custom-server')).toBe(false)

    expect(matchesCherryServer('web_search', CHERRY_MCP_SERVER.WEB_SEARCH)).toBe(true)
    expect(matchesCherryServer('cherry_tools', CHERRY_MCP_SERVER.WEB_SEARCH, ['cherry-tools'])).toBe(true)
    expect(matchesCherryServer('other', CHERRY_MCP_SERVER.WEB_SEARCH, ['cherry-tools'])).toBe(false)
  })

  it('builds, canonicalizes, and strips active and legacy Cherry built-in MCP prefixes', () => {
    expect(buildRawMcpToolName(CHERRY_MCP_SERVER.WEB_SEARCH, 'web_search')).toBe('mcp__web-search__web_search')
    expect(stripCherryBuiltinPrefixes('mcp__files__to_markdown')).toBe('to_markdown')
    expect(stripCherryBuiltinPrefixes('mcp__web_search__web_search')).toBe('web_search')
    expect(stripCherryBuiltinPrefixes('mcp__cherry-tools__to_markdown')).toBe('to_markdown')
    expect(stripCherryBuiltinPrefixes('mcp__cherry_tools__to_markdown')).toBe('to_markdown')
    expect(stripCherryBuiltinPrefixes('mcp__assistant-files__move_to_trash')).toBe('move_to_trash')
    expect(stripCherryBuiltinPrefixes('mcp__external__to_markdown')).toBe('mcp__external__to_markdown')
    expect(stripCherryBuiltinPrefixes('builtin_generate_image')).toBe('generate_image')

    expect(canonicalizeCherryMcpToolName('mcp__cherry-tools__kb_search')).toBe('mcp__knowledge__kb_search')
    expect(canonicalizeCherryMcpToolName('mcp__cherryTools__kbSearch')).toBe('mcp__knowledge__kb_search')
    expect(canonicalizeCherryMcpToolName('mcp__agent-memory__memory')).toBe('mcp__workspace__memory')
    expect(canonicalizeCherryMcpToolName('mcp__skills__install_skill')).toBe('mcp__extensions__install_skill')
    expect(canonicalizeCherryMcpToolName('mcp__mcp-manager__install_mcp_server')).toBe(
      'mcp__extensions__install_mcp_server'
    )
    expect(canonicalizeCherryMcpToolName('mcp__assistant__navigate')).toBe('mcp__app__navigate')
    expect(canonicalizeCherryMcpToolName('mcp__assistant-files__move_to_trash')).toBe('mcp__files__move_to_trash')
    expect(canonicalizeCherryMcpToolName('mcp__assistant-files__read_file')).toBe('mcp__files__read_file')
    expect(canonicalizeCherryMcpToolName('mcp__doctor__read_file')).toBe('mcp__app__read_file')
    expect(canonicalizeCherryMcpToolName('mcp__doctor__doctor_fix')).toBe('mcp__app__doctor_fix')
    expect(canonicalizeCherryMcpToolName('mcp__external__read_file')).toBe('mcp__external__read_file')
  })

  it('honors legacy agent.disabled_tools entries across domain MCP server renames', () => {
    expect(isAgentMcpToolDisabled('mcp__knowledge__kb_search', ['mcp__cherry-tools__kb_search'])).toBe(true)
    expect(isAgentMcpToolDisabled('mcp__knowledge__kb_read', ['mcp__cherry-tools__kb_search'])).toBe(true)
    expect(isAgentMcpToolDisabled('mcp__knowledge__kb_manage', ['mcp__cherry-tools__kb_search'])).toBe(false)
    expect(isAgentMcpToolDisabled('mcp__web-search__web_search', ['mcp__cherry_tools__web_search'])).toBe(true)
    expect(isAgentMcpToolDisabled('mcp__web-search__web_search', ['mcp__cherryTools__webSearch'])).toBe(true)
    expect(isAgentMcpToolDisabled('mcp__workspace__memory', ['mcp__agent-memory__memory'])).toBe(true)
    expect(isAgentMcpToolDisabled('mcp__extensions__install_skill', ['mcp__skills__install_skill'])).toBe(true)
    expect(
      isAgentMcpToolDisabled('mcp__extensions__install_mcp_server', ['mcp__mcp-manager__install_mcp_server'])
    ).toBe(true)
    expect(isAgentMcpToolDisabled('mcp__app__navigate', ['mcp__assistant__navigate'])).toBe(true)
    expect(isAgentMcpToolDisabled('mcp__files__move_to_trash', ['mcp__assistant-files__move_to_trash'])).toBe(true)
    expect(isAgentMcpToolDisabled('mcp__app__doctor_fix', ['mcp__doctor__doctor_fix'])).toBe(true)
    expect(isAgentMcpToolDisabled('mcp__app__read_file', ['mcp__assistant-files__read_file'])).toBe(false)
    expect(isAgentMcpToolDisabled('mcp__files__read_file', ['mcp__doctor__read_file'])).toBe(false)
    expect(isAgentMcpToolDisabled('mcp__web-search__web_search', ['mcp__cherry-tools__*'])).toBe(true)
    expect(isAgentMcpToolDisabled('mcp__workspace__memory', ['mcp__cherry-tools__*'])).toBe(false)
  })

  it('classifies automation REPL, meta, file-mutation, and subagent tool names', () => {
    expect(getAutomationReplToolKind('mcp__automation__js')).toBe('execute')
    expect(getAutomationReplToolKind('automation_repl_reset')).toBe('reset')
    expect(getAutomationReplToolKind('other', 'automation', 'js')).toBe('execute')
    expect(getAutomationReplToolKind('read_file')).toBeUndefined()

    expect(isMetaToolName('codemode')).toBe(true)
    expect(isMetaToolName('tool_search')).toBe(true)
    expect(isMetaToolName('bash')).toBe(false)

    expect(isFileMutationToolName('Edit')).toBe(true)
    expect(isFileMutationToolName('NotebookEdit')).toBe(true)
    expect(isFileMutationToolName('Read')).toBe(false)

    expect(isSubagentToolName('Agent')).toBe(true)
    expect(isSubagentToolName('Task')).toBe(true)
    expect(isSubagentToolName('Read')).toBe(false)
  })

  it('unwraps cherry_studio and suffixed gateway wire names into canonical built-in MCP tool names', () => {
    expect(unwrapCherryGatewayToolName('mcp__cherry_studio__knowledge__kb_search')).toBe('mcp__knowledge__kb_search')
    expect(unwrapCherryGatewayToolName('mcp__cherry_studio_a1b2c3__automation__js')).toBe('mcp__automation__js')
    expect(unwrapCherryGatewayToolName('mcp_cherry_studio.gen_ui__render_ui')).toBe('mcp__gen-ui__render_ui')
    expect(unwrapCherryGatewayToolName('mcp__cherry_studio__web_search__web_search')).toBe(
      'mcp__web-search__web_search'
    )
    expect(unwrapCherryGatewayToolName('mcp__cherry_studio__skills__read_skill')).toBe('mcp__skills__read_skill')
    expect(unwrapCherryGatewayToolName('mcp__cherry_studio__redaction__redaction_update')).toBe(
      'mcp__app__redaction_update'
    )
    expect(unwrapCherryGatewayToolName('cherry_studio:automation__js')).toBe('mcp__automation__js')
    expect(unwrapCherryGatewayToolName('cherry_studio_a1b2c3:redaction__redaction_status')).toBe(
      'mcp__app__redaction_status'
    )
    expect(unwrapCherryGatewayToolName('mcp__cherry_studio__ext_github__list_issues')).toBe(
      'mcp__cherry_studio__ext_github__list_issues'
    )

    expect(canonicalizeCherryMcpToolName('mcp__cherry_studio__gen_ui__render_ui')).toBe('mcp__gen-ui__render_ui')
    expect(stripCherryBuiltinPrefixes('mcp__cherry_studio__knowledge__kb_search')).toBe('kb_search')
    expect(getAutomationReplToolKind('mcp__cherry_studio__automation__js')).toBe('execute')
    expect(getAutomationReplToolKind('mcp__cherry_studio_deadbeef__automation__reset')).toBe('reset')
    expect(isAgentMcpToolDisabled('mcp__cherry_studio__knowledge__kb_search', ['mcp__knowledge__kb_search'])).toBe(true)
    expect(isAgentMcpToolDisabled('mcp__cherry_studio__skills__read_skill', ['mcp__skills__read_skill'])).toBe(true)
    expect(isAgentMcpToolDisabled('Agent', new Set(['Agent']))).toBe(false)
    expect(isAgentMcpToolDisabled('Bash', ['Bash'])).toBe(false)

    expect(extractCherryGatewayWireToolName('mcp__cherry_studio__ext_gh_a1b2c3')).toBe('ext_gh_a1b2c3')
    expect(extractCherryGatewayWireToolName('mcp__cherry_studio_deadbeef__knowledge__kb_search')).toBe(
      'knowledge__kb_search'
    )
    expect(extractCherryGatewayWireToolName('mcp_cherry_studio.ext_srv__long_tool_123456')).toBe(
      'ext_srv__long_tool_123456'
    )
    expect(extractCherryGatewayWireToolName('cherry_studio:automation__js')).toBe('automation__js')
    expect(extractCherryGatewayWireToolName('mcp__other__tool')).toBeUndefined()
  })
})
