import { act, render } from '@testing-library/react'
import { memo, useState } from 'react'
import { describe, expect, it } from 'vitest'

import { createRenderTracker } from '../renderTracker'

describe('createRenderTracker', () => {
  it('measures delta commits and direct render invocations under stimulus', async () => {
    const tracker = createRenderTracker()
    const StableLeaf = memo(function StableLeaf({ label }: { label: string }) {
      tracker.recordRender('stable-leaf')
      return (
        <tracker.Probe id="stable-leaf">
          <span>{label}</span>
        </tracker.Probe>
      )
    })

    let setTick!: (value: number) => void
    function Harness() {
      const [tick, _setTick] = useState(0)
      setTick = _setTick
      return (
        <div>
          <tracker.Probe id="active-leaf">
            <span>{tick}</span>
          </tracker.Probe>
          <StableLeaf label="fixed" />
        </div>
      )
    }

    render(<Harness />)
    expect(tracker.getCommitCount('active-leaf')).toBe(1)
    expect(tracker.getCommitCount('stable-leaf')).toBe(1)
    expect(tracker.getRenderCount('stable-leaf')).toBe(1)

    await tracker.expectStableDuring('stable-leaf', () => {
      act(() => {
        for (let i = 1; i <= 10; i += 1) setTick(i)
      })
    })

    const activeDelta = tracker.measureSync('active-leaf', () => {
      act(() => setTick(11))
    })
    expect(activeDelta.commits).toBe(1)
    expect(tracker.getCommits('active-leaf').at(-1)?.phase).toBe('update')

    tracker.reset('active-leaf')
    expect(tracker.getCommitCount('active-leaf')).toBe(0)
    expect(tracker.getCommitCount('stable-leaf')).toBe(1)
  })

  it('rejects unexpected commits or direct renders with actionable diagnostics', async () => {
    const tracker = createRenderTracker()

    function VolatileLeaf({ count }: { count: number }) {
      tracker.recordRender('volatile')
      return <span>{count}</span>
    }

    const view = render(
      <tracker.Probe id="volatile">
        <VolatileLeaf count={0} />
      </tracker.Probe>
    )

    await expect(
      tracker.expectStableDuring('volatile', () => {
        view.rerender(
          <tracker.Probe id="volatile">
            <VolatileLeaf count={1} />
          </tracker.Probe>
        )
      })
    ).rejects.toThrow(/unexpected re-renders on "volatile" \(commits: \+1, renders: \+1\)/)
  })
})
