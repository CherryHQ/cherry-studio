import { act, renderHook } from '@testing-library/react'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'

import type { ActionTool } from '@renderer/components/ActionTools'
import { useDialogTool } from '@renderer/components/CodeToolbar/hooks/useDialogTool'
import type { BasicPreviewHandles } from '@renderer/components/Preview/types'

const mocks = vi.hoisted(() => ({
  t: (key: string) => key
}))

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: mocks.t })
}))

function findTool(tools: ActionTool[], id: string) {
  const tool = tools.find((candidate) => candidate.id === id)
  expect(tool).toBeDefined()
  return tool!
}

describe('useDialogTool', () => {
  it('registers the preview-dialog action when preview tools are enabled and invokes dialog()', async () => {
    const preview = {
      pan: vi.fn(),
      zoom: vi.fn(),
      copy: vi.fn().mockResolvedValue(true),
      download: vi.fn(),
      dialog: vi.fn().mockResolvedValue(undefined)
    } satisfies BasicPreviewHandles
    const previewRef: { current: BasicPreviewHandles | null } = { current: null }
    const { result, rerender } = renderHook(
      ({ showPreviewTools }) => {
        const [tools, setTools] = useState<ActionTool[]>([])
        useDialogTool({
          showPreviewTools,
          previewRef,
          setTools
        })
        return tools
      },
      { initialProps: { showPreviewTools: true } }
    )

    previewRef.current = preview
    const dialogTool = findTool(result.current, 'dialog')
    expect(dialogTool.type).toBe('core')
    expect(dialogTool.tooltip).toBe('preview.dialog')

    await act(async () => dialogTool.onClick?.())
    expect(preview.dialog).toHaveBeenCalledOnce()

    rerender({ showPreviewTools: false })
    expect(result.current.some((tool) => tool.id === 'dialog')).toBe(false)
  })

  it('hides the preview-dialog action while the preview reports no rendered image', () => {
    const previewRef = { current: null }
    const { result, rerender } = renderHook(
      ({ previewImageReady }) => {
        const [tools, setTools] = useState<ActionTool[]>([])
        useDialogTool({
          showPreviewTools: true,
          previewRef,
          previewImageReady,
          setTools
        })
        return tools
      },
      { initialProps: { previewImageReady: undefined as boolean | undefined } }
    )
    const hasDialog = () => result.current.some((tool) => tool.id === 'dialog')

    expect(hasDialog()).toBe(true)

    rerender({ previewImageReady: false })
    expect(hasDialog()).toBe(false)

    rerender({ previewImageReady: true })
    expect(hasDialog()).toBe(true)
  })
})
