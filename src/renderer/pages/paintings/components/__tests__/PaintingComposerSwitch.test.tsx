import { render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { ComposerSurfaceProps } from '@renderer/components/composer/ComposerSurface'
import { KeepAliveActivity } from '@renderer/components/layout/KeepAliveActivity'
import type { FileEntry } from '@shared/data/types/file'
import type { AbsoluteFilePath } from '@shared/types/file'

import type { PaintingData } from '../../model/types/paintingData'

// Unlike PaintingComposer.test.tsx, this suite keeps the REAL ComposerToolRuntime so
// the provider actually owns `files` — the point of the test. The surface is the only
// stand-in: it exposes the file count and send availability, skipping the toolbar
// (renderLeftControls), keeping the model selector / params button and their data
// deps out of scope.
vi.mock('@renderer/components/composer/ComposerSurface', () => ({
  default: (props: ComposerSurfaceProps) => (
    <button type="button" data-testid="files-count" disabled={props.sendDisabled}>
      {props.filesCount}
    </button>
  )
}))

vi.mock('@renderer/data/hooks/usePreference', () => ({
  usePreference: (key: string) => [key === 'chat.message.font_size' ? 14 : false]
}))

// The model-switch case needs a real capability transition (edit-capable → not), so
// the catalog must actually resolve — the draft-clear is reconciled from that signal
// now, not from a remount. Stub only ComposerToolRuntimeHost (tool runtimes / DataApi
// deps, out of scope here) and keep the real provider + seeding hook driving `files`.
vi.mock('@renderer/components/composer/ComposerToolRuntime', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ComposerToolRuntimeHost: () => null
}))

vi.mock('@renderer/hooks/useModel', () => ({
  useModels: () => ({
    models: [
      { providerId: 'openai', apiModelId: 'edit-model', name: 'Edit', type: ['image_gen'] },
      { providerId: 'openai', apiModelId: 'generate-model', name: 'Generate', type: ['image_gen'] }
    ]
  })
}))

vi.mock('@shared/utils/model', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isEditImageModel: (entry?: { apiModelId?: string }) => entry?.apiModelId === 'edit-model'
}))

const { default: PaintingComposer } = await import('../PaintingComposer')

const makeEntry = (id: string): FileEntry =>
  ({ id, name: `${id}.png`, ext: 'png', size: 100, origin: 'internal' }) as unknown as FileEntry

const makePainting = (id: string, inputFiles: FileEntry[], model = 'gpt-image-1'): PaintingData => ({
  id,
  providerId: 'openai',
  model,
  mode: 'generate',
  prompt: '',
  files: [],
  inputFiles
})

const handlers = {
  generating: false,
  submitting: false,
  onPromptChange: vi.fn(),
  onGenerate: vi.fn(),
  onCancel: vi.fn(),
  onModelSelect: vi.fn(),
  onConfigChange: vi.fn(),
  onGenerateRandomSeed: vi.fn()
}

describe('PaintingComposer painting switch', () => {
  beforeEach(() => {
    vi.mocked(window.api.ipcApi.request).mockImplementation(async (route, input) => {
      if (route === 'file.get_physical_path') return { ok: true, data: `/p/${(input as { id: string }).id}.png` }
      if (route === 'file.create_internal_entry') {
        return { ok: true, data: makeEntry((input as { path: AbsoluteFilePath }).path) }
      }
      return undefined
    })
  })

  // The provider key lives on ComposerToolRuntimeProvider (which owns `files`), so a
  // painting switch remounts it and the next painting's inputs fully replace the
  // previous ones — they never accumulate or leak across the boundary. (The subtle
  // in-flight-writeback race the key removes is timing-dependent and not separately
  // asserted; this guards the user-visible contract.)
  it('replaces composer files with the newly selected painting across switches', async () => {
    const filesCount = () => screen.getByTestId('files-count').textContent

    const { rerender } = render(
      <PaintingComposer {...handlers} painting={makePainting('A', [makeEntry('a1'), makeEntry('a2')])} />
    )
    await waitFor(() => expect(filesCount()).toBe('2'))

    rerender(<PaintingComposer {...handlers} painting={makePainting('B', [makeEntry('b1')])} />)
    await waitFor(() => expect(filesCount()).toBe('1'))

    rerender(<PaintingComposer {...handlers} painting={makePainting('C', [])} />)
    await waitFor(() => expect(filesCount()).toBe('0'))
  })

  it('waits for restored references and resumes an interrupted load when the tab returns', async () => {
    const path = Promise.withResolvers<string>()
    vi.mocked(window.api.ipcApi.request).mockImplementationOnce(async () => ({ ok: true, data: await path.promise }))
    const painting = {
      ...makePainting('A', [makeEntry('a1'), makeEntry('a2')], 'edit-model'),
      prompt: 'Change the sky'
    }
    const tab = (mode: 'visible' | 'hidden') => (
      <KeepAliveActivity mode={mode}>
        <PaintingComposer {...handlers} painting={painting} />
      </KeepAliveActivity>
    )
    const { rerender } = render(tab('visible'))
    expect.soft(screen.getByRole('button')).toBeDisabled()
    rerender(tab('hidden'))
    path.resolve('/p/a1.png')
    rerender(tab('visible'))
    await waitFor(() => expect(screen.getByRole('button')).toHaveTextContent('2'))
    expect(screen.getByRole('button')).toBeEnabled()
  })

  // switchModel clears inputFiles for a generate-only model on the SAME painting id.
  // The model in the provider key remounts the bridge so the stale chip can't linger
  // (and later be resurrected onto a model that can't accept it).
  it('clears input files when the model stops accepting images on the same painting', async () => {
    // Route A: the provider keys on `painting.id` alone, so a same-painting model
    // switch does NOT remount. The clear is reconciled from the capability signal
    // (`accept` → `reject`) instead — which is why the catalog has to resolve here.
    const filesCount = () => screen.getByTestId('files-count').textContent

    const { rerender } = render(
      <PaintingComposer {...handlers} painting={makePainting('A', [makeEntry('a1')], 'edit-model')} />
    )
    await waitFor(() => expect(filesCount()).toBe('1'))

    rerender(<PaintingComposer {...handlers} painting={makePainting('A', [], 'generate-model')} />)
    await waitFor(() => expect(filesCount()).toBe('0'))
  })
})
