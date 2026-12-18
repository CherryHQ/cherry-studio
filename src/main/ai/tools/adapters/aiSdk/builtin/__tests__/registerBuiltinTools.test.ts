import { mockBuiltinPlugins } from '@test-helpers/builtinPlugins'
import { describe, expect, it, vi } from 'vitest'

import { READ_FILE_TOOL_NAME } from '@shared/ai/builtinTools'

import { ToolRegistry } from '../../registry'
import { registerBuiltinTools } from '../registerBuiltinTools'

describe('registerBuiltinTools', () => {
  it('refreshes the chat tool set and never defers tools that require approval', () => {
    const reg = new ToolRegistry()
    registerBuiltinTools(reg)
    const select = () =>
      reg.selectActive({ mcpToolIds: new Set(), hasAnyKnowledgeBase: true, knowledgeBaseIds: ['docs'] })
    const previous = select()
    expect(previous.find((entry) => entry.name === 'kb_manage')).toMatchObject({
      defer: 'never',
      tool: { needsApproval: true }
    })
    try {
      mockBuiltinPlugins([], {
        'builtin.knowledge-base': {
          tools: {
            mcp: {
              kb_read: { enabled: false },
              kb_search: { autoApprove: false },
              kb_manage: { autoApprove: true }
            }
          }
        }
      })
      for (const name of ['kb_read', 'kb_search']) {
        const stale = previous.find((entry) => entry.name === name)!
        expect(() => stale.tool.execute!({}, { toolCallId: 'test', messages: [] })).toThrow(
          /disabled or requires new approval/
        )
      }
      expect(select().some((entry) => entry.name === 'kb_read')).toBe(false)
      expect(select().find((entry) => entry.name === 'kb_search')).toMatchObject({
        defer: 'never',
        tool: { needsApproval: true }
      })
      expect(select().find((entry) => entry.name === 'kb_manage')?.tool.needsApproval).toBe(false)
    } finally {
      mockBuiltinPlugins()
    }
    expect(select().some((entry) => entry.name === 'kb_read')).toBe(true)
    expect(select().find((entry) => entry.name === 'kb_search')?.tool.needsApproval).toBeFalsy()
  })

  it('registers shared automation tools once even when both surfaces contribute them', () => {
    const reg = new ToolRegistry()
    const register = vi.spyOn(reg, 'register')
    registerBuiltinTools(reg)
    const names = register.mock.calls.map(([entry]) => entry.name)
    expect(names.filter((name) => name.startsWith('automation_repl')).sort()).toEqual([
      'automation_repl',
      'automation_repl_reset'
    ])
    expect(names).toEqual(
      expect.arrayContaining([
        'web_search',
        'web_fetch',
        'kb_search',
        'kb_read',
        'kb_manage',
        'kb_list',
        'generate_image',
        'render_ui'
      ])
    )
  })

  it('gates read_file on file attachments', () => {
    const reg = new ToolRegistry()
    registerBuiltinTools(reg)
    const readFile = reg.getByName(READ_FILE_TOOL_NAME)
    expect(readFile?.applies?.({ mcpToolIds: new Set(), hasFileAttachments: false })).toBe(false)
    expect(readFile?.applies?.({ mcpToolIds: new Set(), hasFileAttachments: true })).toBe(true)
  })
})
