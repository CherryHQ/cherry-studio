import { act, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { AgentFileDiffView } from '../AgentFileDiffView'

const diffModules = vi.hoisted(() => {
  const started = Promise.withResolvers<void>()
  const ready = Promise.withResolvers<void>()
  return {
    load: vi.fn(() => {
      started.resolve()
      return ready.promise
    }),
    started: started.promise,
    resolve: ready.resolve
  }
})

vi.mock('@pierre/diffs', async () => {
  await diffModules.load()

  return {
    parseDiffFromFile: vi.fn(() => ({ files: [] })),
    registerCustomTheme: vi.fn()
  }
})

vi.mock('@pierre/diffs/react', async () => {
  await diffModules.load()

  return {
    FileDiff: () => <div>Rendered diff</div>
  }
})

vi.mock('@renderer/hooks/useCodeStyle', () => ({
  useCodeStyle: () => ({
    activeCodeTheme: 'github-light',
    isCodeThemeDark: false
  })
}))

describe('AgentFileDiffView lazy boundary', () => {
  it('does not evaluate the diff renderer when imported', () => {
    expect(diffModules.load).not.toHaveBeenCalled()
  })

  it('keeps children mounted while the diff renderer loads', async () => {
    render(
      <AgentFileDiffView filePath="example.ts" hunks={[{ oldString: 'old', newString: 'new' }]}>
        <span>Tool output</span>
      </AgentFileDiffView>
    )

    const child = screen.getByText('Tool output')
    await diffModules.started
    expect(screen.queryByText('Rendered diff')).not.toBeInTheDocument()

    await act(async () => {
      diffModules.resolve()
      await vi.dynamicImportSettled()
    })

    expect(screen.getByText('Rendered diff')).toBeInTheDocument()
    expect(screen.getByText('Tool output')).toBe(child)
  })
})
