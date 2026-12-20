import { mockBuiltinPlugins } from '@test-helpers/builtinPlugins'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { describe, expect, it, vi } from 'vitest'

import { READ_FILE_TOOL_NAME } from '@shared/ai/builtinTools'

import { ToolRegistry } from '../../registry'
import { registerBuiltinTools } from '../registerBuiltinTools'

describe('registerBuiltinTools', () => {
  it('revokes Gen UI even when the request scope still grants it', () => {
    const reg = new ToolRegistry()
    registerBuiltinTools(reg)
    const select = () =>
      reg.selectActive({ mcpToolIds: new Set(), genUiEnabled: true }).find((entry) => entry.name === 'render_ui')
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.gen_ui.enabled', true)
    const stale = select()!
    try {
      MockMainPreferenceServiceUtils.setPreferenceValue('chat.gen_ui.enabled', false)
      expect(select()).toBeUndefined()
      expect(() => stale.tool.execute!({}, { toolCallId: 'test', messages: [] })).toThrow(/disabled/)
    } finally {
      MockMainPreferenceServiceUtils.setPreferenceValue('chat.gen_ui.enabled', true)
    }
  })

  it('revokes selected tools when the entire plugin is switched off mid-request', () => {
    const reg = new ToolRegistry()
    registerBuiltinTools(reg)
    const select = () =>
      reg.selectActive({ mcpToolIds: new Set(), hasAnyKnowledgeBase: true, knowledgeBaseIds: ['docs'] })
    const stale = select().find((entry) => entry.name === 'kb_manage')!
    mockBuiltinPlugins(['builtin.knowledge-base'])
    expect(select().some((entry) => entry.name === 'kb_manage')).toBe(false)
    expect(() => stale.tool.execute!({}, { toolCallId: 'test', messages: [] })).toThrow(/disabled/)
  })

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

  it('keeps reset available without advertising a disabled browser in the shared JS tool', () => {
    const reg = new ToolRegistry()
    registerBuiltinTools(reg)
    MockMainPreferenceServiceUtils.setPreferenceValue('app.browser.agent_control.enabled', true)
    MockMainPreferenceServiceUtils.setPreferenceValue('app.computer_use.agent_control.enabled', true)
    mockBuiltinPlugins([], { 'builtin.browser': { tools: { mcp: { js: { enabled: false } } } } })
    try {
      const select = (computerUseEnabled: boolean) =>
        reg.selectActive({ mcpToolIds: new Set(), browserEnabled: true, computerUseEnabled })
      const browser = select(false).map((entry) => entry.name)
      expect(browser).toContain('automation_repl_reset')
      expect(browser).not.toContain('automation_repl')
      const js = select(true).find((entry) => entry.name === 'automation_repl')!
      expect(js.tool.description).toContain('cherry-computer')
      expect(js.tool.description).not.toContain('cherry-browser')
    } finally {
      MockMainPreferenceServiceUtils.setPreferenceValue('app.browser.agent_control.enabled', false)
      MockMainPreferenceServiceUtils.setPreferenceValue('app.computer_use.agent_control.enabled', false)
    }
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
