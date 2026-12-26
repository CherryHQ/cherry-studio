import { beforeEach, describe, expect, it, vi } from 'vitest'

import enUsCatalog from '@renderer/i18n/locales/en-us.json'

import { getAgentBuiltinTools } from '../builtinTools'

const platform = vi.hoisted(() => ({ current: 'darwin' }))
vi.mock('@renderer/utils/platform', () => ({
  get platform() {
    return platform.current
  }
}))

const knowledgeTools = [
  {
    id: 'mcp__knowledge__kb_search',
    labelKey: 'agent.tools.builtin.kb_search.label',
    category: 'context'
  },
  {
    id: 'mcp__knowledge__kb_manage',
    labelKey: 'agent.tools.builtin.kb_manage.label',
    category: 'context'
  }
]
const isKnowledgeTool = ({ id }: { id: string }) => id.startsWith('mcp__knowledge__kb_')

describe('getAgentBuiltinTools', () => {
  beforeEach(() => {
    platform.current = 'darwin'
  })

  it.each(['claude-code', 'pi-durable'] as const)(
    'adds only the two knowledge switches when %s is bound',
    (runtime) => {
      const unbound = getAgentBuiltinTools(runtime, false)
      const bound = getAgentBuiltinTools(runtime, true)

      expect(unbound.filter(isKnowledgeTool)).toEqual([])
      expect(bound.filter(isKnowledgeTool)).toMatchObject(knowledgeTools)
      expect(bound.filter((tool) => !isKnowledgeTool(tool))).toEqual(unbound)
      expect(bound).toHaveLength(unbound.length + 2)
    }
  )

  it('preserves Pi native rows and their order on macOS and includes built-in plugin tools', () => {
    const nativeIds = [
      'read',
      'grep',
      'find',
      'ls',
      'bash',
      'terminal_open',
      'terminal_send',
      'terminal_list',
      'terminal_signal',
      'terminal_read',
      'terminal_close',
      'shell_task_list',
      'shell_task_read',
      'shell_task_stop',
      'edit',
      'write',
      'tool_search',
      'codemode'
    ]
    const unbound = getAgentBuiltinTools('pi-durable', false)
    expect(unbound.map((tool) => tool.id).filter((id) => !id.startsWith('mcp__'))).toEqual(nativeIds)
    expect(unbound.map((tool) => tool.id)).toEqual(
      expect.arrayContaining([
        'mcp__browser',
        'mcp__computer',
        'mcp__web-search__web_search',
        'mcp__image-generation__generate_image',
        'mcp__gen-ui__render_ui'
      ])
    )
    expect(getAgentBuiltinTools('pi-durable', true)).toHaveLength(unbound.length + 2)
  })

  it.each(['darwin', 'linux', 'win32'])('platform-gates Pi PowerShell on %s', (os) => {
    platform.current = os
    expect(getAgentBuiltinTools('pi-durable', true).some((tool) => tool.id === 'powershell')).toBe(os === 'win32')
  })

  it.each(['claude-code', 'pi-durable'] as const)(
    'defines en-us label and description keys for every %s built-in tool across platforms',
    (runtime) => {
      const catalog = enUsCatalog as Record<string, string>
      const missing: string[] = []

      for (const os of ['darwin', 'linux', 'win32'] as const) {
        platform.current = os
        for (const tool of getAgentBuiltinTools(runtime, true)) {
          for (const key of [tool.labelKey, tool.descriptionKey]) {
            if (!catalog[key]?.trim()) {
              missing.push(`${os}:${tool.id}:${key}`)
            }
          }
        }
      }

      expect(missing).toEqual([])
    }
  )
})
