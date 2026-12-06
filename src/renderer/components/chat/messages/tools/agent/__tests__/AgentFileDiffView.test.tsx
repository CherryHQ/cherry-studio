import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { t } from 'i18next'
import { describe, expect, it, vi } from 'vitest'

import { AgentFileDiffView } from '../AgentFileDiffView'

const diffModules = vi.hoisted(() => {
  let resolve: () => void
  const loadingGate = new Promise<void>((resolveGate) => {
    resolve = resolveGate
  })

  return {
    coreEvaluated: vi.fn(),
    reactEvaluated: vi.fn(),
    loadingGate,
    resolve: resolve!
  }
})

vi.mock('@pierre/diffs', async () => {
  diffModules.coreEvaluated()
  await diffModules.loadingGate

  return {
    parseDiffFromFile: vi.fn(() => ({ files: [] })),
    registerCustomTheme: vi.fn()
  }
})

vi.mock('@pierre/diffs/react', async () => {
  diffModules.reactEvaluated()
  await diffModules.loadingGate

  return {
    FileDiff: ({ options }: { options: { diffStyle: string } }) => (
      <div data-diff-style={options.diffStyle}>Rendered diff</div>
    )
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
    expect(diffModules.coreEvaluated).not.toHaveBeenCalled()
    expect(diffModules.reactEvaluated).not.toHaveBeenCalled()
  })

  it('keeps children mounted while the diff loads and exposes split view to keyboard users', async () => {
    const user = userEvent.setup()
    render(
      <AgentFileDiffView filePath="example.ts" hunks={[{ oldString: 'old', newString: 'new' }]}>
        <span>Tool output</span>
      </AgentFileDiffView>
    )

    const child = screen.getByText('Tool output')
    await waitFor(() => {
      expect(diffModules.coreEvaluated).toHaveBeenCalledTimes(1)
    })
    expect(screen.queryByText('Rendered diff')).not.toBeInTheDocument()

    diffModules.resolve()

    expect(await screen.findByText('Rendered diff')).toBeInTheDocument()
    expect(diffModules.reactEvaluated).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Tool output')).toBe(child)

    const diff = screen.getByText('Rendered diff')
    const splitView = screen.getByRole('button', { name: t('code_block.split.label'), pressed: false })
    expect(diff).toHaveAttribute('data-diff-style', 'unified')
    await user.tab()
    expect(splitView).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(screen.getByRole('button', { name: t('code_block.split.label'), pressed: true })).toHaveFocus()
    expect(diff).toHaveAttribute('data-diff-style', 'split')
    await user.keyboard(' ')
    expect(splitView).toHaveAttribute('aria-pressed', 'false')
    expect(diff).toHaveAttribute('data-diff-style', 'unified')
  })
})
