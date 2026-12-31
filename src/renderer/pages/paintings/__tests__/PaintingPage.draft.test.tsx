import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { mockUseInfiniteFlatItems, mockUseQuery } from '@test-mocks/renderer/useDataApi'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { Activity, type ReactNode, useEffect, useState } from 'react'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import type { ComposerSurfaceProps } from '@renderer/components/composer/ComposerSurface'
import { TabIdContext } from '@renderer/hooks/tab'
import { OPEN_MAIN_ROUTE_EVENT, type OpenMainRouteEvent, openRoute } from '@renderer/services/mainWindowNavigation'
import { dictationService } from '@renderer/services/voice'
import { type AbsoluteFilePath, FILE_TYPE } from '@shared/types/file'

vi.mock('@cherrystudio/ui', (importOriginal) => importOriginal())
vi.mock('@renderer/components/composer/ComposerSurface', () => ({
  default: (props: ComposerSurfaceProps) => (
    <div>
      {props.queueContent}
      <textarea aria-label="prompt" value={props.text} onChange={(event) => props.onTextChange(event.target.value)} />
      <button
        type="button"
        onClick={() =>
          props.setFiles((files) => [
            ...files,
            {
              fileTokenSourceId: 'dusk',
              path: '/tmp/dusk.png' as AbsoluteFilePath,
              name: 'dusk.png',
              origin_name: 'dusk.png',
              ext: '.png',
              size: 1,
              type: FILE_TYPE.IMAGE
            }
          ])
        }>
        attach image
      </button>
      <output aria-label="attached images">{props.filesCount}</output>
      {props.renderLeftControls?.({} as never, undefined)}
    </div>
  )
}))
vi.mock('@renderer/components/composer/ComposerToolbarControls', () => ({
  ComposerToolbarControls: (props: { renderContextControls: (state: { iconOnly: boolean }) => ReactNode }) =>
    props.renderContextControls({ iconOnly: false })
}))
vi.mock('../components/PaintingStrip', () => ({ default: () => null }))

import PaintingPage from '../PaintingPage'

/** One tab that shows a single route at a time and stays mounted while hidden, like the main window's tabs. */
function Tab({ hidden = false }: { hidden?: boolean }) {
  const [path, setPath] = useState('/app/paintings')
  useEffect(() => {
    const open = (event: Event) => {
      event.preventDefault()
      setPath((event as OpenMainRouteEvent).detail.path)
    }
    window.addEventListener(OPEN_MAIN_ROUTE_EVENT, open)
    return () => window.removeEventListener(OPEN_MAIN_ROUTE_EVENT, open)
  }, [])
  return (
    <TabIdContext value="tab-1">
      <Activity mode={hidden ? 'hidden' : 'visible'}>
        {path === '/app/paintings' ? <PaintingPage /> : <main aria-label="other page">{path}</main>}
      </Activity>
    </TabIdContext>
  )
}

const catalog = (...providerIds: string[]) => {
  const data = {
    '/providers': providerIds.map((id) => ({ id, name: id, isEnabled: true, apiKeys: [], settings: {} })),
    '/models': providerIds.map((providerId) => ({
      id: `${providerId}::${providerId}-image`,
      providerId,
      apiModelId: `${providerId}-image`,
      name: `${providerId} image`,
      capabilities: ['image-generation'],
      inputModalities: ['text', 'image'],
      outputModalities: ['image'],
      isEnabled: true,
      isHidden: false
    }))
  }
  mockUseQuery.mockImplementation((path) => ({
    data: data[path as keyof typeof data] as never,
    isLoading: false,
    isRefreshing: false,
    error: undefined,
    refetch: async () => undefined,
    mutate: async () => undefined
  }))
}

describe('PaintingPage draft', () => {
  beforeEach(async () => {
    MockCacheUtils.resetMocks()
    MockUsePreferenceUtils.resetMocks()
    await i18n.changeLanguage('en-US')
    const historyItems: never[] = []
    mockUseInfiniteFlatItems.mockReturnValue(historyItems)
    catalog()
  })

  it.each([
    [
      'Voice Settings opened from the dictation notice',
      '/settings/voice',
      () => userEvent.click(screen.getByRole('button', { name: 'Open Voice Settings' }))
    ],
    ['another page', '/app/chat', async () => act(() => openRoute('/app/chat'))]
  ])('keeps the prompt and reference images of an ungenerated draft across %s', async (_, path, leave) => {
    const snapshot = vi.spyOn(dictationService, 'getSnapshot').mockReturnValue({
      phase: 'failed',
      error: 'microphone_permission',
      elapsedMs: 0,
      recoveryAvailable: false
    })
    onTestFinished(() => snapshot.mockRestore())
    const user = userEvent.setup()
    render(<Tab />)
    await user.type(screen.getByLabelText('prompt'), 'A lighthouse at dusk')
    await user.click(screen.getByRole('button', { name: 'attach image' }))

    await leave()
    expect(screen.getByLabelText('other page')).toHaveTextContent(path)
    act(() => openRoute('/app/paintings'))

    expect(screen.getByLabelText('prompt')).toHaveValue('A lighthouse at dusk')
    expect(screen.getByLabelText('attached images')).toHaveTextContent('1')
  })

  it('keeps the shown model with its reference image when another provider becomes the first choice', async () => {
    MockUsePreferenceUtils.setPreferenceValue('feature.paintings.default_provider', 'removed')
    catalog('openai')
    const user = userEvent.setup()
    render(<Tab />)
    await user.type(screen.getByLabelText('prompt'), 'Dusk')
    await user.click(screen.getByRole('button', { name: 'attach image' }))
    expect(screen.getByRole('button', { name: /openai image/ })).toBeInTheDocument()

    act(() => openRoute('/settings/provider'))
    catalog('gemini', 'openai')
    act(() => openRoute('/app/paintings'))

    expect(screen.getByLabelText('attached images')).toHaveTextContent('1')
    expect(screen.getByRole('button', { name: /openai image/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /gemini image/ })).not.toBeInTheDocument()
  })

  it('does not hand a reference image to another provider after the shown provider was turned off', async () => {
    MockUsePreferenceUtils.setPreferenceValue('feature.paintings.default_provider', 'openai')
    catalog('openai')
    const user = userEvent.setup()
    const tab = render(<Tab />)
    await user.type(screen.getByLabelText('prompt'), 'Dusk')
    await user.click(screen.getByRole('button', { name: 'attach image' }))
    expect(screen.getByRole('button', { name: /openai image/ })).toBeInTheDocument()

    tab.rerender(<Tab hidden />)
    catalog('gemini')
    tab.rerender(<Tab />)
    expect(screen.getByLabelText('attached images')).toHaveTextContent('1')
    expect(screen.queryByRole('button', { name: /openai image/ })).not.toBeInTheDocument()
    act(() => openRoute('/app/chat'))
    act(() => openRoute('/app/paintings'))

    expect(screen.getByLabelText('attached images')).toHaveTextContent('1')
    expect(screen.queryByRole('button', { name: /gemini image/ })).not.toBeInTheDocument()

    act(() => openRoute('/app/chat'))
    catalog('gemini', 'openai')
    act(() => openRoute('/app/paintings'))
    expect(screen.getByRole('button', { name: /openai image/ })).toBeInTheDocument()
  })
})
