import { vi } from 'vitest'

import { getDefaultValue } from '@shared/data/preference/preferenceUtils'

/**
 * Mock PreferenceService for testing
 * Provides common preference defaults used across the application
 */

// Default preference values used in tests
export const mockPreferenceDefaults: Record<string, any> = {
  // Export preferences
  'data.export.markdown.force_dollar_math': false,
  'data.export.markdown.exclude_citations': false,
  'data.export.markdown.standardize_citations': true,
  'data.export.markdown.show_model_name': false,
  'data.export.markdown.show_model_provider': false,

  // UI preferences
  'ui.language': 'zh-CN',
  'ui.theme': 'light',
  'ui.font_size': 14,

  'agent.skills.external_export.enabled': false,

  // AI preferences
  'ai.default_model': 'gpt-4',
  'ai.temperature': 0.7,
  'ai.max_tokens': 2000,

  // Feature flags
  'feature.code_cli.agent_order': [],
  'feature.code_cli.auto_update': getDefaultValue('feature.code_cli.auto_update'),
  'feature.web_search': true,
  'feature.reasoning': false,
  'feature.tool_calling': true,

  // User preferences
  'user.name': 'MockUser',

  // App preferences
  'app.user.name': 'MockUser',
  'app.language': 'zh-CN',
  'app.browser.start_page.mode': getDefaultValue('app.browser.start_page.mode'),
  'app.browser.start_page.custom_url': getDefaultValue('app.browser.start_page.custom_url'),
  'feature.code_cli.workspace': getDefaultValue('feature.code_cli.workspace'),

  // Mirrors the generated schema defaults — without them the hook returns
  // null and UI gated on the master switch renders its disabled state.
  'chat.context_settings.enabled': true,
  'chat.context_settings.max_messages': null,
  'chat.context_settings.truncate_threshold': 50000,
  'chat.context_settings.compress.enabled': true,
  'chat.context_settings.compress.model_id': null,

  // Agent file pane settings (generated schema defaults)
  'feature.agent.file_pane.tree_position': 'left',
  'feature.agent.file_pane.auto_save': true,
  'feature.agent.file_pane.tab_indent': true,
  'feature.agent.file_pane.word_wrap': true,
  'feature.agent.file_pane.indent_guides': true,
  'feature.agent.file_pane.show_whitespace': false,
  'feature.agent.file_pane.scroll_past_end': false,
  'feature.agent.file_pane.tab_size': 2,
  // Agent diff pane settings (generated schema defaults)
  'feature.agent.diff_pane.diff_style': getDefaultValue('feature.agent.diff_pane.diff_style'),
  'feature.agent.diff_pane.word_wrap': getDefaultValue('feature.agent.diff_pane.word_wrap'),
  'feature.agent.diff_pane.tree_position': getDefaultValue('feature.agent.diff_pane.tree_position'),
  'feature.agent.diff_pane.hide_tests': getDefaultValue('feature.agent.diff_pane.hide_tests'),
  'feature.agent.diff_pane.hide_ignored': getDefaultValue('feature.agent.diff_pane.hide_ignored'),
  'feature.agent.diff_pane.hide_generated': getDefaultValue('feature.agent.diff_pane.hide_generated'),
  'feature.agent.diff_pane.hide_reviewed': getDefaultValue('feature.agent.diff_pane.hide_reviewed'),
  'feature.agent.diff_pane.auto_collapse_reviewed': getDefaultValue('feature.agent.diff_pane.auto_collapse_reviewed'),
  'chat.topics.sort': getDefaultValue('chat.topics.sort'),
  'agent.session.sort': getDefaultValue('agent.session.sort'),
  'agent.details.sections': getDefaultValue('agent.details.sections'),
  'agent.workbench.config': getDefaultValue('agent.workbench.config'),
  'agent.workbench.hints': getDefaultValue('agent.workbench.hints')

  // Add more defaults as needed
}

const createMockPreferenceState = (customDefaults: Record<string, any> = {}) =>
  new Map<string, any>(Object.entries({ ...mockPreferenceDefaults, ...customDefaults }))

export const mockPreferenceState = createMockPreferenceState()

/**
 * Mock implementation of PreferenceService
 */
export const createMockPreferenceService = (
  customDefaults: Record<string, any> = {},
  state = createMockPreferenceState(customDefaults)
) => {
  const listeners = new Map<string, Set<() => void>>()
  const subscriptions = new Map<string, Promise<boolean>>()
  const alignedValues = new Map<string, any>(state)
  const resetState = () => {
    subscriptions.clear()
    alignedValues.clear()
    state.clear()
    listeners.clear()
    Object.entries({ ...mockPreferenceDefaults, ...customDefaults }).forEach(([key, value]) => {
      state.set(key, value)
      alignedValues.set(key, value)
    })
  }

  const getAuthoritative = vi.fn(async (key: string) => state.get(key) ?? undefined)
  const ensureSubscription = vi.fn(async (key: string): Promise<boolean> => {
    if (!subscriptions.has(key)) subscriptions.set(key, Promise.resolve(true))
    return subscriptions.get(key)!
  })
  const ensureFreshSubscription = vi.fn(async (key: string) => {
    try {
      if (!(await ensureSubscription(key))) return { ok: false } as const
      const value = await getAuthoritative(key)
      if (value === undefined || value === null) return { ok: false } as const
      const changed = alignedValues.get(key) !== value
      alignedValues.set(key, value)
      state.set(key, value)
      if (changed) listeners.get(key)?.forEach((listener) => listener())
      return { ok: true, value } as const
    } catch {
      return { ok: false } as const
    }
  })

  return {
    get: vi.fn((key: string) => {
      const value = state.get(key)
      return Promise.resolve(value !== undefined ? value : null)
    }),

    getAuthoritative,
    ensureSubscription,
    ensureFreshSubscription,

    getMultiple: vi.fn((keys: Record<string, string>) => {
      const result: Record<string, any> = {}
      Object.entries(keys).forEach(([alias, key]) => {
        const value = state.get(key)
        result[alias] = value !== undefined ? value : null
      })
      return Promise.resolve(result)
    }),

    set: vi.fn((key: string, value: any) => {
      alignedValues.set(key, value)
      state.set(key, value)
      listeners.get(key)?.forEach((listener) => listener())
      return Promise.resolve()
    }),

    setMultiple: vi.fn((values: Record<string, any>) => {
      Object.entries(values).forEach(([key, value]) => {
        alignedValues.set(key, value)
        state.set(key, value)
        listeners.get(key)?.forEach((listener) => listener())
      })
      return Promise.resolve()
    }),

    // Mirrors the main-process single-field edit: applies the edit to the current value and notifies,
    // so a caller never writes back a stale whole-map snapshot.
    editFileProcessorOption: vi.fn((processorId: string, edit: any) => {
      const key = 'feature.file_processing.overrides'
      const current = (state.get(key) as Record<string, any> | undefined) ?? {}
      const override = current[processorId] ?? {}
      let next: Record<string, any>
      if (edit.type === 'apiKeys') {
        next = { ...override, apiKeys: edit.apiKeys }
      } else if (edit.type === 'langs') {
        next = { ...override, options: { ...override.options, langs: edit.langs } }
      } else {
        next = {
          ...override,
          capabilities: {
            ...override.capabilities,
            [edit.feature]: { ...override.capabilities?.[edit.feature], [edit.field]: edit.value }
          }
        }
      }
      const value = { ...current, [processorId]: next }
      alignedValues.set(key, value)
      state.set(key, value)
      listeners.get(key)?.forEach((listener) => listener())
      return Promise.resolve()
    }),

    preload: vi.fn(() => Promise.resolve()),

    preloadAll: vi.fn(() => Promise.resolve()),

    subscribeChange: (key: string) => (listener: () => void) => {
      if (!listeners.has(key)) listeners.set(key, new Set())
      listeners.get(key)!.add(listener)
      void Promise.resolve()
        .then(() => ensureSubscription(key))
        .catch(() => undefined)
      return () => {
        listeners.get(key)?.delete(listener)
      }
    },

    getCachedValue: vi.fn((key: string) => {
      return state.get(key)
    }),

    isCached: vi.fn((key: string) => {
      return state.has(key)
    }),

    delete: vi.fn((key: string) => {
      state.delete(key)
      return Promise.resolve()
    }),

    clear: vi.fn(() => {
      state.clear()
      return Promise.resolve()
    }),

    _getSubscriberCount: (key: string) => listeners.get(key)?.size ?? 0,

    // Internal state access for testing
    _getMockState: () => Object.fromEntries(state),
    _resetMockState: resetState
  }
}

// Default mock instance
export const mockPreferenceService = createMockPreferenceService({}, mockPreferenceState)

// Export for easy mocking in individual tests
export const MockPreferenceService = {
  preferenceService: mockPreferenceService
}
