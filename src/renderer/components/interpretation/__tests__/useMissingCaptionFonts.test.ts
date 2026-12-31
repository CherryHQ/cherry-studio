import { renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useMissingCaptionFonts } from '../useMissingCaptionFonts'
import { captionIpc } from './captionFixtures'

vi.mock('@renderer/ipc', async () => (await import('./captionFixtures')).captionIpc.module)

describe('useMissingCaptionFonts', () => {
  beforeEach(() => captionIpc.reset())

  it('names the fonts this computer does not have, once it knows', async () => {
    captionIpc.answer('system.get_fonts', () => ['Arial', 'Songti SC'])
    const { result } = renderHook(() => useMissingCaptionFonts())
    expect(result.current.size).toBe(0)
    await waitFor(() => expect([...result.current]).toEqual(['rounded', 'kai']))
  })

  it('names none when the fonts cannot be listed', async () => {
    const listing = vi.fn(() => Promise.reject(new Error('no')))
    captionIpc.answer('system.get_fonts', listing)
    const { result } = renderHook(() => useMissingCaptionFonts())
    await vi.waitFor(() => expect(listing).toHaveBeenCalled())
    await Promise.resolve()
    expect(result.current.size).toBe(0)
  })
})
