import { render, screen } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { GenericToolCall } from '@cherrystudio/agent-runtime/tools'
import { loggerService } from '@logger'
import { BUILTIN_TOOL_LABEL_KEYS, getBuiltinToolLabelKey } from '@renderer/i18n/label'
import enUs from '@renderer/i18n/locales/en-us.json'
import i18n, { initI18n } from '@renderer/i18n/resolver'

import { toolDisplayTitle, type ToolCallIdentity } from '../../model/toolCallView'
import { presentGenericTool } from '../GenericTool'

function renderHeader(tool: GenericToolCall) {
  return render(<>{presentGenericTool({ tool }).header}</>)
}

function captureMissingKeys(run: () => void): string[] {
  const missingEvents: string[] = []
  const onMissing = (_lngs: readonly string[], _ns: string, key: string) => missingEvents.push(key)
  i18n.on('missingKey', onMissing)
  try {
    run()
  } finally {
    i18n.off('missingKey', onMissing)
  }
  return missingEvents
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
    const missingEvents = captureMissingKeys(() => {
      renderHeader({
        kind: 'generic',
        name: 'mcp__docs__lookup',
        title: 'mcp__docs__lookup',
        category: 'other'
      })
    })
    expect(screen.getByText('Mcp docs lookup')).toBeInTheDocument()
    expect(missingEvents).toEqual([])
    expect(missingKeyErrors()).toEqual([])
  })

  it('does not request a missing label for an unknown non-MCP tool', () => {
    const missingEvents = captureMissingKeys(() => {
      renderHeader({
        kind: 'generic',
        name: 'NotARealTool',
        title: 'NotARealTool',
        category: 'other'
      })
    })
    expect(screen.getByText('Not a real tool')).toBeInTheDocument()
    expect(missingEvents).toEqual([])
    expect(missingKeyErrors()).toEqual([])
  })

  it.each([
    ['ToolSearch', 'Search tools'],
    ['PowerShell', 'Run PowerShell commands']
  ])('uses the known translated label for %s', (name, label) => {
    const missingEvents = captureMissingKeys(() => {
      renderHeader({
        kind: 'generic',
        name,
        title: name,
        category: 'other'
      })
    })
    expect(screen.getByText(label)).toBeInTheDocument()
    expect(missingEvents).toEqual([])
    expect(missingKeyErrors()).toEqual([])
  })

  it('returns the fallback title for an unknown built-in tool without a label lookup', () => {
    const identity: ToolCallIdentity = {
      toolCallId: 'call-1',
      wireName: 'NotARealTool',
      displayName: 'NotARealTool',
      toolType: 'builtin'
    }
    let title = ''
    const missingEvents = captureMissingKeys(() => {
      title = toolDisplayTitle(identity, i18n.t)
    })
    expect(title).toBe('NotARealTool')
    expect(missingEvents).toEqual([])
    expect(missingKeyErrors()).toEqual([])
  })

  it('resolves ToolSearch through its known label', () => {
    const identity: ToolCallIdentity = {
      toolCallId: 'call-1',
      wireName: 'ToolSearch',
      displayName: 'ToolSearch',
      toolType: 'builtin'
    }
    expect(toolDisplayTitle(identity, i18n.t)).toBe('Search tools')
    expect(missingKeyErrors()).toEqual([])
  })

  it('only maps known tools and gives each one an English label', () => {
    expect(getBuiltinToolLabelKey('NotARealTool')).toBeUndefined()
    expect(getBuiltinToolLabelKey('ToolSearch')).toBe('agent.tools.builtin.tool_search.label')
    for (const labelKey of Object.values(BUILTIN_TOOL_LABEL_KEYS)) {
      expect(enUs[labelKey as keyof typeof enUs], labelKey).toBeTruthy()
    }
  })

  it('still logs a missing literal key without a fallback', () => {
    i18n.t('agent.tools.builtin.not_a_real_tool.label')
    expect(missingKeyErrors()).toHaveLength(1)
  })
})
