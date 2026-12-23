import { act, cleanup, render, screen } from '@testing-library/react'
import i18n from 'i18next'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type { PlantUmlRenderResponse } from '@renderer/workers/plantUml.worker'

import { CodeBlockView } from '../CodeBlockView'

vi.mock('@renderer/components/ActionTools', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useImageTools: () => ({ pan: vi.fn(), zoom: vi.fn(), copy: vi.fn(), download: vi.fn(), dialog: vi.fn() })
}))
vi.mock('@renderer/hooks/useCodeStyle', () => ({ useCodeStyle: () => ({}) }))
vi.mock('@renderer/components/CodeViewer', () => ({ default: () => <pre>source</pre> }))

class FakeWorker {
  static current: FakeWorker | undefined
  static posts = 0
  onmessage: ((event: MessageEvent<PlantUmlRenderResponse>) => void) | null = null
  onerror: ((event: ErrorEvent) => void) | null = null
  postMessage() {
    FakeWorker.posts++
  }
  terminate() {
    FakeWorker.current = undefined
  }
  constructor() {
    FakeWorker.current = this
  }
}

const advance = (ms = 300) => act(() => vi.advanceTimersByTimeAsync(ms))

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('Worker', FakeWorker)
  FakeWorker.posts = 0
})

afterEach(async () => {
  cleanup()
  await act(async () => {})
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

// A failure hides the image tools; that must not restart the render and wipe the failure it just reported.
it('renders a persistently failing PlantUML block once and keeps its Details action', async () => {
  render(
    <CodeBlockView language="plantuml" editable={false}>
      {'@startuml\nAlice -> \n@enduml'}
    </CodeBlockView>
  )
  await vi.waitFor(async () => {
    await advance()
    expect(FakeWorker.posts).toBe(1)
  })

  await act(async () => {
    FakeWorker.current?.onmessage?.(new MessageEvent('message', { data: { error: 'Syntax Error?', line: 2 } }))
  })
  await advance(2000)

  expect(FakeWorker.posts).toBe(1)
  expect(screen.getByText(i18n.t('preview.render.failed'))).toBeInTheDocument()
  expect(screen.getByRole('button', { name: i18n.t('common.detail') })).toBeInTheDocument()
})
