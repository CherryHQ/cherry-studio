import { render, screen } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { GenericToolCall } from '@cherrystudio/agent-runtime/tools'
import { loggerService } from '@logger'
import i18n, { initI18n } from '@renderer/i18n/resolver'

import { toolDisplayTitle, type ToolCallIdentity } from '../../model/toolCallView'
import { presentGenericTool } from '../GenericTool'

function renderHeader(tool: GenericToolCall) {
  return render(<>{presentGenericTool({ tool }).header}</>)
}

let missingErrors: unknown[][] = []

beforeAll(async () => {
  await initI18n()
  await i18n.changeLanguage('en-US')
})

beforeEach(() => {
  missingErrors = []
  vi.spyOn(loggerService, 'error').mockImplementation((...args: unknown[]) => {
    missingErrors.push(args)
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

const missingKeyErrors = () =>
  missingErrors.filter(([message]) => typeof message === 'string' && message.startsWith('Missing key:'))

describe('generic tool labels', () => {
  it('does not request missing built-in labels for an external MCP tool', () => {
    const missingEvents: string[] = []
    const onMissing = (_lngs: readonly string[], _ns: string, key: string) => missingEvents.push(key)
    i18n.on('missingKey', onMissing)
    try {
      renderHeader({
        kind: 'generic',
        name: 'mcp__docs__lookup',
        title: 'mcp__docs__lookup',
        category: 'other'
      })
      expect(screen.getByText('Mcp docs lookup')).toBeInTheDocument()
    } finally {
      i18n.off('missingKey', onMissing)
    }
    expect(missingEvents).toEqual([])
    expect(missingKeyErrors()).toEqual([])
  })

  it.each([
    ['ToolSearch', 'Tool search'],
    ['PowerShell', 'Power shell']
  ])('falls back silently for %s when its label is not translated', (name, label) => {
    renderHeader({
      kind: 'generic',
      name,
      title: name,
      category: 'other'
    })
    expect(screen.getByText(label)).toBeInTheDocument()
    expect(missingKeyErrors()).toEqual([])
  })

  it('returns the fallback title for a built-in tool without a translated label', () => {
    const identity: ToolCallIdentity = {
      toolCallId: 'call-1',
      wireName: 'ToolSearch',
      displayName: 'ToolSearch',
      toolType: 'builtin'
    }
    expect(toolDisplayTitle(identity, i18n.t)).toBe('ToolSearch')
    expect(missingKeyErrors()).toEqual([])
  })

  it('still logs a missing literal key without a fallback', () => {
    i18n.t('agent.tools.builtin.not_a_real_tool.label')
    expect(missingKeyErrors()).toHaveLength(1)
  })
})
