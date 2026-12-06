import { act, renderHook, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { ComposerAttachment } from '@renderer/utils/message/composerAttachment'
import type { FileEntry } from '@shared/data/types/file'
import type { AbsoluteFilePath } from '@shared/types/file'

import { usePaintingComposerInputFiles } from '../usePaintingComposerInputFiles'

const makeEntry = (id: string): FileEntry =>
  ({ id, name: `${id}.png`, ext: 'png', size: 100, origin: 'internal' }) as unknown as FileEntry

describe('usePaintingComposerInputFiles appendSignal (iterate #25593)', () => {
  beforeEach(() => {
    const getPhysicalPath = vi.fn(async ({ id }: { id: string }) => `/p/${id}.png` as AbsoluteFilePath)
    const createInternalEntry = vi.fn(async () => makeEntry('fe-new'))
    window.api = {
      ...window.api,
      file: { ...window.api.file, getPhysicalPath, createInternalEntry }
    }
  })

  it('appends an iterate entry as a chip without wiping existing draft attachments', async () => {
    const { result, rerender } = renderHook(
      (props: { appendSignal: { entry: FileEntry; nonce: number; paintingId: string } | null }) => {
        const [files, setFiles] = useState<ComposerAttachment[]>([
          {
            fileTokenSourceId: 'src-draft',
            path: '/tmp/draft.png' as AbsoluteFilePath,
            name: 'draft.png',
            origin_name: 'draft.png',
            ext: '.png',
            size: 10,
            type: 'image'
          }
        ])
        const { materializeInputs } = usePaintingComposerInputFiles({
          paintingId: 'p1',
          inputFiles: [],
          files,
          setFiles,
          inputCapability: 'accept',
          providerId: 'openai',
          appendSignal: props.appendSignal
        })
        return { files, setFiles, materializeInputs }
      },
      { initialProps: { appendSignal: null as { entry: FileEntry; nonce: number; paintingId: string } | null } }
    )

    // SEED with empty inputFiles clears the mount-time draft on first commit.
    await waitFor(() => expect(result.current.files).toEqual([]))

    // Restore a user-attached draft chip, then iterate.
    await act(async () => {
      result.current.setFiles([
        {
          fileTokenSourceId: 'src-draft',
          path: '/tmp/draft.png' as AbsoluteFilePath,
          name: 'draft.png',
          origin_name: 'draft.png',
          ext: '.png',
          size: 10,
          type: 'image'
        }
      ])
    })
    rerender({ appendSignal: { entry: makeEntry('fe-iterate'), nonce: 1, paintingId: 'p1' } })

    await waitFor(() => expect(result.current.files).toHaveLength(2))
    expect(result.current.files.map((f) => f.path)).toEqual(['/tmp/draft.png', '/p/fe-iterate.png'])

    // Materialization includes both the draft and the iterated entry.
    let out = { entries: [] as FileEntry[], complete: false }
    await act(async () => {
      out = await result.current.materializeInputs()
    })
    expect(out.complete).toBe(true)
    // Draft chip has no cached entry so it is imported; iterate entry reuses cache.
    expect(out.entries.map((e) => e.id).sort()).toEqual(['fe-iterate', 'fe-new'].sort())
  })

  it('dedupes a repeated iterate signal for the same entry', async () => {
    const entry = makeEntry('fe-dup')
    const { result, rerender } = renderHook(
      (props: { appendSignal: { entry: FileEntry; nonce: number; paintingId: string } | null }) => {
        const [files, setFiles] = useState<ComposerAttachment[]>([])
        const { materializeInputs } = usePaintingComposerInputFiles({
          paintingId: 'p1',
          inputFiles: [],
          files,
          setFiles,
          inputCapability: 'accept',
          providerId: 'openai',
          appendSignal: props.appendSignal
        })
        return { files, materializeInputs }
      },
      { initialProps: { appendSignal: null as { entry: FileEntry; nonce: number; paintingId: string } | null } }
    )
    await act(async () => {})
    rerender({ appendSignal: { entry, nonce: 1, paintingId: 'p1' } })
    await waitFor(() => expect(result.current.files).toHaveLength(1))
    rerender({ appendSignal: { entry, nonce: 1, paintingId: 'p1' } })
    await act(async () => {
      await Promise.resolve()
    })
    // Same signal object re-rendered: no duplicate chip.
    expect(result.current.files).toHaveLength(1)
  })

  it('ignores an iterate signal bound to a different painting', async () => {
    const { result, rerender } = renderHook(
      (props: { appendSignal: { entry: FileEntry; nonce: number; paintingId: string } | null }) => {
        const [files, setFiles] = useState<ComposerAttachment[]>([])
        const { materializeInputs } = usePaintingComposerInputFiles({
          paintingId: 'p1',
          inputFiles: [],
          files,
          setFiles,
          inputCapability: 'accept',
          providerId: 'openai',
          appendSignal: props.appendSignal
        })
        return { files, materializeInputs }
      },
      { initialProps: { appendSignal: null as { entry: FileEntry; nonce: number; paintingId: string } | null } }
    )
    await act(async () => {})
    rerender({ appendSignal: { entry: makeEntry('fe-other'), nonce: 2, paintingId: 'p2' } })
    await act(async () => {
      await Promise.resolve()
    })
    expect(result.current.files).toHaveLength(0)
  })
})
