import { describe, expect, it } from 'vitest'

import { projectBuiltinToolCall, projectPiCanonicalToolCall } from '../builtinToolAdapter'

const HOST_SHELL_TOOLS = [
  'terminal_open',
  'terminal_send',
  'terminal_list',
  'terminal_signal',
  'terminal_read',
  'terminal_close',
  'shell_task_list',
  'shell_task_read',
  'shell_task_stop'
]

describe('builtinToolAdapter', () => {
  it.each(HOST_SHELL_TOOLS)('projects app shell tool %s as a shell-category generic', (name) => {
    const expected = {
      kind: 'generic',
      name,
      title: name,
      category: 'shell',
      args: { execution_id: 'exec-1' },
      output: 'done'
    }
    expect(projectBuiltinToolCall(name, { execution_id: 'exec-1' }, 'done')).toMatchObject(expected)
    expect(projectPiCanonicalToolCall(name, { execution_id: 'exec-1' }, 'done')).toMatchObject(expected)
  })

  it('leaves Pi runtime shell tools and unknown tools to the runtime fallback', () => {
    expect(projectBuiltinToolCall('bash', {})).toBeUndefined()
    expect(projectBuiltinToolCall('powershell', {})).toBeUndefined()
    expect(projectBuiltinToolCall('custom_tool', {})).toBeUndefined()
    expect(projectPiCanonicalToolCall('custom_tool', {})).toMatchObject({ kind: 'generic', category: 'other' })
  })

  it('projects cherry_studio gateway-wrapped built-in tools to canonical UI cards', () => {
    expect(projectBuiltinToolCall('mcp__cherry_studio__knowledge__kb_search', { query: 'roadmap' })).toMatchObject({
      kind: 'custom',
      customType: 'cherry:kb_search'
    })
    expect(projectBuiltinToolCall('mcp__cherry_studio_ab12__automation__js', { code: '1+1' })).toMatchObject({
      kind: 'custom',
      customType: 'cherry:automation_repl'
    })
    expect(projectBuiltinToolCall('mcp__cherry_studio__web_search__web_search', { query: 'cherry' })).toMatchObject({
      kind: 'web_search'
    })
  })

  it('uses resolveGatewayToolDisplayInfo to restore truncated external and built-in tool names', () => {
    const resolver = (wireName: string) => {
      if (wireName === 'ext_github__create_pu_a1b2c3') {
        return {
          serverName: 'GitHub',
          toolName: 'create_pull_request',
          displayName: 'GitHub: Create Pull Request'
        }
      }
      if (wireName === 'knowledge__kb_se_deadbe') {
        return {
          serverName: 'knowledge',
          toolName: 'kb_search',
          displayName: 'Search KB'
        }
      }
      return undefined
    }

    expect(
      projectBuiltinToolCall('mcp__cherry_studio__ext_github__create_pu_a1b2c3', { title: 'PR' }, undefined, {
        resolveGatewayToolDisplayInfo: resolver
      })
    ).toMatchObject({
      kind: 'generic',
      name: 'mcp__GitHub__create_pull_request',
      title: 'GitHub: Create Pull Request'
    })

    expect(
      projectBuiltinToolCall('mcp__cherry_studio_abcdef__knowledge__kb_se_deadbe', { query: 'x' }, undefined, {
        resolveGatewayToolDisplayInfo: resolver
      })
    ).toMatchObject({
      kind: 'custom',
      customType: 'cherry:kb_search'
    })
  })

  it('projects gateway tool_search, tool_invoke, and codemode meta-tools as META custom cards', () => {
    expect(projectBuiltinToolCall('mcp__cherry_studio__tool_search', { query: 'kb' })).toMatchObject({
      kind: 'custom',
      customType: 'cherry:meta'
    })
    expect(projectBuiltinToolCall('mcp__cherry_studio__tool_invoke', { name: 'ext_srv__x' })).toMatchObject({
      kind: 'custom',
      customType: 'cherry:meta'
    })
    expect(projectBuiltinToolCall('mcp__cherry_studio__codemode', { code: 'return 1;' })).toMatchObject({
      kind: 'custom',
      customType: 'cherry:meta'
    })
  })
})
