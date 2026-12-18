import { describe, expect, it } from 'vitest'

import {
  buildCherryBuiltinMcpToolName,
  buildRawMcpToolName,
  CHERRY_MCP_SERVER,
  getAutomationReplToolKind,
  isFileMutationToolName,
  isMetaToolName,
  isSubagentToolName,
  normalizeCherryMcpServerId,
  stripCherryBuiltinPrefixes
} from '../cherryToolIdentity'

describe('cherryToolIdentity', () => {
  it('normalizes Pi underscore-sanitized Cherry MCP server IDs back to hyphenated IDs', () => {
    expect(normalizeCherryMcpServerId('cherry_tools')).toBe(CHERRY_MCP_SERVER.CHERRY_TOOLS)
    expect(normalizeCherryMcpServerId('agent_memory')).toBe(CHERRY_MCP_SERVER.AGENT_MEMORY)
    expect(normalizeCherryMcpServerId('cherry-tools')).toBe(CHERRY_MCP_SERVER.CHERRY_TOOLS)
    expect(normalizeCherryMcpServerId('custom-server')).toBe('custom-server')
    expect(normalizeCherryMcpServerId(undefined)).toBeUndefined()
  })

  it('builds and strips Cherry built-in MCP prefixes consistently across runtimes', () => {
    expect(buildRawMcpToolName('browser', 'navigate')).toBe('mcp__browser__navigate')
    expect(buildCherryBuiltinMcpToolName('web_search')).toBe('mcp__cherry-tools__web_search')
    expect(stripCherryBuiltinPrefixes('mcp__cherry-tools__to_markdown')).toBe('to_markdown')
    expect(stripCherryBuiltinPrefixes('mcp__cherry_tools__to_markdown')).toBe('to_markdown')
    expect(stripCherryBuiltinPrefixes('builtin_generate_image')).toBe('generate_image')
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
})
