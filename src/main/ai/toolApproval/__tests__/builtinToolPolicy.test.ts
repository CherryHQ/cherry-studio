import { describe, expect, it, vi } from 'vitest'

import { application } from '@application'

import { findBuiltinToolPolicy, listBuiltinToolPolicies, toMcpRuntimeName } from '../builtinToolPolicy'

const WITHOUT_HOST_TOOLS: ReadonlySet<string> = new Set(['cherry-tools', 'agent-memory', 'skills', 'mcp-manager'])
const WITH_HOST_TOOLS: ReadonlySet<string> = new Set([...WITHOUT_HOST_TOOLS, 'assistant', 'assistant-files'])

describe('builtinToolPolicy', () => {
  it('requires review on both policy paths when auto-approval is disabled and never lifts protected tools', async () => {
    const prefs = application.get('PreferenceService')
    await prefs.set('feature.plugins.disabled_components', ['builtin.web-search/ask/cherry-tools/web_fetch'])
    try {
      expect(findBuiltinToolPolicy('mcp__cherry-tools__web_fetch', WITHOUT_HOST_TOOLS)).toMatchObject({
        approval: 'required',
        bypassApproval: 'enforce'
      })
      expect(
        listBuiltinToolPolicies({ approval: 'auto', mountedServers: WITHOUT_HOST_TOOLS }).map(toMcpRuntimeName)
      ).not.toContain('mcp__cherry-tools__web_fetch')
      expect(findBuiltinToolPolicy('mcp__cherry-tools__kb_manage', WITHOUT_HOST_TOOLS)?.approval).toBe('required')
    } finally {
      await prefs.set('feature.plugins.disabled_components', [])
    }
  })

  it('queries static policies before preferences are available', () => {
    const get = vi.spyOn(application.get('PreferenceService'), 'get').mockImplementation(() => {
      throw new Error('Preferences are not initialized')
    })
    try {
      expect(listBuiltinToolPolicies({ approval: 'auto' }).map(toMcpRuntimeName)).toContain('mcp__assistant__navigate')
      expect(findBuiltinToolPolicy('mcp__browser__click', WITHOUT_HOST_TOOLS)).toBeUndefined()
    } finally {
      get.mockRestore()
    }
  })

  it('authorizes known browser tools together and honors revocation without approving unknown tools', async () => {
    const preferences = application.get('PreferenceService')
    const mountedServers = new Set(['browser'])
    await preferences.set('app.browser.agent_control.enabled', true)
    for (const toolName of ['open', 'snapshot', 'click', 'scroll', 'execute', 'list_web_tools', 'call_web_tool']) {
      expect(findBuiltinToolPolicy(`mcp__browser__${toolName}`, mountedServers)?.approval).toBe('auto')
    }
    expect(findBuiltinToolPolicy('mcp__browser__future_tool', mountedServers)).toBeUndefined()
    expect(findBuiltinToolPolicy('mcp__browser__click', WITHOUT_HOST_TOOLS)).toBeUndefined()
    await preferences.set('app.browser.agent_control.enabled', false)
    expect(findBuiltinToolPolicy('mcp__browser__click', mountedServers)?.approval).toBe('required')
  })

  it('filters Assistant-only entries when their MCP servers are not mounted', () => {
    expect(findBuiltinToolPolicy('mcp__assistant__diagnose', WITHOUT_HOST_TOOLS)).toBeUndefined()
    expect(findBuiltinToolPolicy('mcp__assistant__diagnose', WITH_HOST_TOOLS)?.approval).toBe('required')
    expect(
      listBuiltinToolPolicies({ mountedServers: WITHOUT_HOST_TOOLS }).every((entry) =>
        WITHOUT_HOST_TOOLS.has(entry.serverName)
      )
    ).toBe(true)
  })

  it('does not auto-approve an undeclared future tool', () => {
    expect(findBuiltinToolPolicy('mcp__cherry-tools__future_mutator', WITHOUT_HOST_TOOLS)).toBeUndefined()
    expect(
      listBuiltinToolPolicies({ approval: 'auto', mountedServers: WITHOUT_HOST_TOOLS })
        .map(toMcpRuntimeName)
        .includes('mcp__cherry-tools__future_mutator')
    ).toBe(false)
  })

  // Catches every inline UI waiting on an approval prompt, though drawing it changes nothing.
  it('auto-approves render_ui on cherry-tools only', () => {
    expect(findBuiltinToolPolicy('mcp__cherry-tools__render_ui', WITHOUT_HOST_TOOLS)?.approval).toBe('auto')
    expect(findBuiltinToolPolicy('mcp__weather__render_ui', new Set(['weather']))).toBeUndefined()
  })

  it('auto-approves Session renames only when cherry-tools is mounted', () => {
    expect(findBuiltinToolPolicy('mcp__cherry-tools__session_rename', WITHOUT_HOST_TOOLS)?.approval).toBe('auto')
    expect(findBuiltinToolPolicy('mcp__cherry-tools__session_rename', new Set())).toBeUndefined()
  })

  it('asks before every Agent or Assistant create and every settings change, even under Full Access, while config stays approval-free', () => {
    for (const runtimeName of [
      'mcp__assistant__create_agent',
      'mcp__assistant__create_assistant',
      'mcp__assistant__update_agent',
      'mcp__cherry-tools__agent_create',
      'mcp__cherry-tools__assistant_create',
      'mcp__cherry-tools__config_update'
    ]) {
      expect(findBuiltinToolPolicy(runtimeName, WITH_HOST_TOOLS)).toMatchObject({
        approval: 'required',
        bypassApproval: 'enforce'
      })
    }
    expect(findBuiltinToolPolicy('mcp__cherry-tools__config', WITHOUT_HOST_TOOLS)?.approval).toBe('auto')
  })
})
