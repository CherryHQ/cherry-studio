import { render, screen, waitFor } from '@testing-library/react'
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
    expect(diffModules.coreEvaluated).not.toHaveBeenCalled()
    expect(diffModules.reactEvaluated).not.toHaveBeenCalled()
  })

  it('keeps children mounted while the diff renderer loads', async () => {
    render(
      <AgentFileDiffView filePath="example.ts" hunks={[{ oldString: 'old', newString: 'new' }]}>
        <span>Tool output</span>
      </AgentFileDiffView>
    )

    const child = screen.getByText('Tool output')
    // StyledDiffView imports `@pierre/diffs/react` before `@pierre/diffs`
    // (the latter via diffParser), and both mock factories await the same
    // loading gate — so the core mock cannot fire until the gate resolves.
    // Wait on whichever mock the import reaches first (with a generous
    // timeout for full-suite CI load); the gate still proves the renderer
    // has not rendered before resolve().
    await waitFor(
      () => {
        expect(
          diffModules.coreEvaluated.mock.calls.length + diffModules.reactEvaluated.mock.calls.length
        ).toBeGreaterThan(0)
      },
      { timeout: 10_000 }
    )
    expect(screen.queryByText('Rendered diff')).not.toBeInTheDocument()

    diffModules.resolve()

    expect(await screen.findByText('Rendered diff', undefined, { timeout: 10_000 })).toBeInTheDocument()
    expect(diffModules.coreEvaluated).toHaveBeenCalledTimes(1)
    expect(diffModules.reactEvaluated).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Tool output')).toBe(child)
  })
})
