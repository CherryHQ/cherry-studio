import { act, renderHook } from '@testing-library/react'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'

import type { ActionTool } from '@renderer/components/ActionTools'
import { useRunInTerminalTool } from '@renderer/components/CodeToolbar/hooks/useRunInTerminalTool'

const mocks = vi.hoisted(() => ({
  t: (key: string) => key
}))

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: mocks.t })
}))

describe('useRunInTerminalTool', () => {
  it('registers as a core tool, runs only while idle, and unregisters when disabled', () => {
    const onRun = vi.fn()
    const { result, rerender } = renderHook(
      ({ enabled, isRunning }) => {
        const [tools, setTools] = useState<ActionTool[]>([])
        useRunInTerminalTool({ enabled, isRunning, onRun, setTools })
        return tools
      },
      { initialProps: { enabled: true, isRunning: false } }
    )

    expect(result.current).toHaveLength(1)
    expect(result.current[0]).toMatchObject({
      id: 'run-in-terminal',
      type: 'core',
      tooltip: 'code_block.run_in_terminal'
    })

    act(() => result.current[0].onClick?.())
    expect(onRun).toHaveBeenCalledOnce()

    rerender({ enabled: true, isRunning: true })
    act(() => result.current[0].onClick?.())
    expect(onRun).toHaveBeenCalledOnce()

    rerender({ enabled: false, isRunning: true })
    expect(result.current).toEqual([])
  })
})
