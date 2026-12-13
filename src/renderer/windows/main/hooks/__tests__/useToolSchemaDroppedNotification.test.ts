import { act, renderHook } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import enUS from '@renderer/i18n/locales/en-us.json'
import i18n, { initI18n } from '@renderer/i18n/resolver'
import { toast } from '@renderer/services/toast'

import { useToolSchemaDroppedNotification } from '../useToolSchemaDroppedNotification'

const mockUseIpcOn = vi.hoisted(() => vi.fn())

vi.mock('@renderer/ipc', () => ({
  useIpcOn: mockUseIpcOn
}))

// Real toast store and real i18n — this suite asserts the text the user actually
// sees, so neither `services/toast` nor `react-i18next` may be mocked here.
vi.mock('@renderer/services/toast', (importOriginal) => importOriginal())
vi.mock('@cherrystudio/ui', async () => import('@cherrystudio/ui/components/primitives/toast'))

describe('useToolSchemaDroppedNotification', () => {
  let originalLanguage: string

  beforeAll(async () => {
    await initI18n()
    originalLanguage = i18n.language
    await i18n.changeLanguage('en-US')
  })

  afterAll(async () => {
    await i18n.changeLanguage(originalLanguage)
  })

  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    toast.closeAll()
  })

  it('shows a warning toast naming the dropped tools on ai.tool_schema.dropped', () => {
    let emitDropped: ((payload: { toolNames: string[] }) => void) | undefined
    mockUseIpcOn.mockImplementation((event: string, handler: (payload: { toolNames: string[] }) => void) => {
      if (event === 'ai.tool_schema.dropped') emitDropped = handler
    })

    renderHook(() => useToolSchemaDroppedNotification())

    expect(mockUseIpcOn).toHaveBeenCalledWith('ai.tool_schema.dropped', expect.any(Function))

    act(() => {
      emitDropped?.({ toolNames: ['broken', 'other'] })
    })

    // Guard: real i18n must have resolved the pack the assertions below compare against.
    expect(i18n.resolvedLanguage).toBe('en-US')

    const shown = toast.getToastQueue().toasts.find((item) => item.type === 'warning')
    expect(shown?.title).toBe(enUS['chat.tools.schema_dropped_title'])
    expect(shown?.description).toBe(enUS['chat.tools.schema_dropped_description'].replace('{{tools}}', 'broken, other'))
    expect(shown?.description).toContain('broken')
  })

  it('replaces the toast in place when the event fires again', () => {
    let emitDropped: ((payload: { toolNames: string[] }) => void) | undefined
    mockUseIpcOn.mockImplementation((event: string, handler: (payload: { toolNames: string[] }) => void) => {
      if (event === 'ai.tool_schema.dropped') emitDropped = handler
    })

    renderHook(() => useToolSchemaDroppedNotification())

    act(() => {
      emitDropped?.({ toolNames: ['broken', 'other'] })
    })
    act(() => {
      emitDropped?.({ toolNames: ['retried'] })
    })

    const warnings = toast.getToastQueue().toasts.filter((item) => item.type === 'warning')
    expect(warnings).toHaveLength(1)
    expect(warnings[0].description).toBe(enUS['chat.tools.schema_dropped_description'].replace('{{tools}}', 'retried'))
    expect(warnings[0].description).not.toContain('broken')
  })
})
