import { act, renderHook, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { getComposerClipboardPasteOverride } from '@renderer/components/composer/composerPaste'
import i18n from '@renderer/i18n/resolver'
import { toast } from '@renderer/services/toast'
import type { ComposerAttachment } from '@renderer/utils/message/composerAttachment'
import {
  COMPOSER_CLIPBOARD_FRAGMENT_MIME,
  createComposerRichClipboardContentFromDraft,
  readComposerClipboardFragment
} from '@renderer/utils/message/composerClipboard'
import type { FileEntry } from '@shared/data/types/file'
import type { AbsoluteFilePath } from '@shared/types/file'

import { type InputCapability, usePaintingComposerInputFiles } from '../usePaintingComposerInputFiles'

const makeEntry = (id: string, ext = 'png'): FileEntry =>
  ({ id, name: `${id}.${ext}`, ext, size: 100, origin: 'internal' }) as unknown as FileEntry

const makeAttachment = (sourceId: string, path: string): ComposerAttachment => ({
  fileTokenSourceId: sourceId,
  path: path as AbsoluteFilePath,
  name: 'x.png',
  origin_name: 'x.png',
  ext: '.png',
  size: 100,
  type: 'image'
})

const getPhysicalPath = vi.fn<(...args: any[]) => any>()
const createInternalEntry = vi.fn<(...args: any[]) => any>()

describe('usePaintingComposerInputFiles', () => {
  beforeEach(() => {
    getPhysicalPath
      .mockReset()
      .mockImplementation(async (params: { id: string }) => `/p/${params.id}.png` as AbsoluteFilePath)
    createInternalEntry
      .mockReset()
      .mockImplementation(async (params: { path: AbsoluteFilePath }) =>
        makeEntry(params.path.includes('new') ? 'fe-new' : 'fe-x')
      )
    vi.mocked(window.api.ipcApi.request).mockImplementation(async (route, input) => {
      if (route === 'file.create_internal_entry') return { ok: true, data: await createInternalEntry(input) }
      if (route === 'file.get_physical_path') return { ok: true, data: await getPhysicalPath(input) }
      return undefined
    })
  })

  it('seeds composer attachments from existing input files', async () => {
    const { result } = renderStatefulHarness('p1', [makeEntry('fe-1')])
    await waitFor(() => expect(result.current.files.map((file) => file.path)).toEqual(['/p/fe-1.png']))
  })

  it('keeps the draft images a restored painting starts with', () => {
    const setFiles = vi.fn()

    renderHook(() =>
      usePaintingComposerInputFiles({
        paintingId: 'p2',
        inputFiles: [],
        files: [makeAttachment('src-draft', '/tmp/draft.png')],
        setFiles,
        inputCapability: 'accept',
        providerId: 'openai'
      })
    )

    expect(setFiles).not.toHaveBeenCalled()
  })

  it('materializes a newly added attachment to a FileEntry without an eager hold', async () => {
    const setFiles = vi.fn()

    const { result, rerender } = renderHook(
      (props: Parameters<typeof usePaintingComposerInputFiles>[0]) => usePaintingComposerInputFiles(props),
      {
        initialProps: {
          paintingId: 'p3',
          inputFiles: [] as FileEntry[],
          files: [] as ComposerAttachment[],
          setFiles,
          inputCapability: 'accept' as const,
          providerId: 'openai'
        }
      }
    )

    rerender({
      paintingId: 'p3',
      inputFiles: [],
      files: [makeAttachment('src-new', '/tmp/new.png')],
      setFiles,
      inputCapability: 'accept',
      providerId: 'openai'
    })

    // Materialization is deferred to this call (mirroring chat's send-time
    // buildFileParts); nothing is imported during the draft window.
    let out = { entries: [] as FileEntry[], complete: false }
    await act(async () => {
      out = await result.current.materializeInputs()
    })
    expect(out.complete).toBe(true)
    expect(out.entries).toHaveLength(1)
    expect(out.entries[0].id).toBe('fe-new')
    expect(createInternalEntry).toHaveBeenCalledWith({
      source: 'path',
      path: '/tmp/new.png',
      cleanupPolicy: 'delete_when_unreferenced'
    })
  })

  // Stateful harness mirroring the provider: the SEED's `setFiles` re-renders with
  // the seeded attachments, so a cache-hit materialization reuses them.
  const renderStatefulHarness = (paintingId: string, inputFiles: FileEntry[]) =>
    renderHook(() => {
      const [files, setFiles] = useState<ComposerAttachment[]>([])
      const { materializeInputs } = usePaintingComposerInputFiles({
        paintingId,
        inputFiles,
        files,
        setFiles,
        inputCapability: 'accept',
        providerId: 'openai'
      })
      return { files, materializeInputs }
    })

  it('reuses seeded entries and carries a seed-failed one to the tail', async () => {
    getPhysicalPath.mockImplementation(async ({ id }: { id: string }) =>
      id === 'fe-bad' ? Promise.reject(new Error('unresolvable')) : `/p/${id}.png`
    )

    // fe-bad fails to seed (no chip) but survives; fe-ok seeds and materializes from cache.
    const { result } = renderStatefulHarness('p-partial', [makeEntry('fe-bad'), makeEntry('fe-ok')])

    await waitFor(() => expect(result.current.files).toHaveLength(1))
    let out = { entries: [] as FileEntry[], complete: false }
    await act(async () => {
      out = await result.current.materializeInputs()
    })
    expect(out.complete).toBe(true)
    expect(out.entries.map((entry) => entry.id)).toEqual(['fe-ok', 'fe-bad'])
    // fe-ok came from the seed cache — no re-import.
    expect(createInternalEntry).not.toHaveBeenCalled()
  })

  it('re-imports a cached entry that was reclaimed since it was cached', async () => {
    // A cached id is not proof the row survives. Any send ending before `generate`
    // persists the painting refs leaves materialized entries zero-referenced, and
    // the cleanup pass then reclaims them — correctly. Without a probe the cache
    // would keep handing out the dead id, which PaintingService silently drops from
    // the refs: the chip stays visible while its image vanishes from the request.
    const seeded = makeEntry('fe-gone')
    getPhysicalPath.mockResolvedValue('/p/fe-gone.png')

    const { result } = renderStatefulHarness('p-reclaimed', [seeded])
    await waitFor(() => expect(result.current.files).toHaveLength(1))

    // The entry is reclaimed between seeding and the send: the probe now rejects.
    getPhysicalPath.mockRejectedValue(new Error('not found'))
    createInternalEntry.mockResolvedValue(makeEntry('fe-fresh'))

    let out = { entries: [] as FileEntry[], complete: false }
    await act(async () => {
      out = await result.current.materializeInputs()
    })

    // Re-imported from the attachment path rather than handed the dead id.
    expect(out.complete).toBe(true)
    expect(out.entries.map((entry) => entry.id)).toEqual(['fe-fresh'])
    expect(createInternalEntry).toHaveBeenCalledTimes(1)
  })

  it('carries every input through when all seeds fail to resolve their path', async () => {
    getPhysicalPath.mockRejectedValue(new Error('blob missing'))

    const { result } = renderStatefulHarness('p-fail', [makeEntry('fe-1'), makeEntry('fe-2')])

    // Both fail to seed → no chips, but both are preserved.
    await waitFor(() => expect(getPhysicalPath).toHaveBeenCalledTimes(2))
    await act(async () => {
      await Promise.resolve()
    })

    let out = { entries: [] as FileEntry[], complete: false }
    await act(async () => {
      out = await result.current.materializeInputs()
    })
    // A transient read error never shrinks the input list handed to generation.
    expect(out.complete).toBe(true)
    expect(out.entries.map((entry) => entry.id)).toEqual(['fe-1', 'fe-2'])
    expect(createInternalEntry).not.toHaveBeenCalled()
  })

  it('drops the chip and notifies when an attachment fails to materialize', async () => {
    createInternalEntry.mockImplementation(async ({ path }: { path: string }) =>
      path.includes('bad') ? Promise.reject(new Error('promote failed')) : makeEntry('fe-ok')
    )
    const setFiles = vi.fn()

    const { result, rerender } = renderHook(
      (props: Parameters<typeof usePaintingComposerInputFiles>[0]) => usePaintingComposerInputFiles(props),
      {
        initialProps: {
          paintingId: 'p-wb-fail',
          inputFiles: [] as FileEntry[],
          files: [] as ComposerAttachment[],
          setFiles,
          inputCapability: 'accept' as const,
          providerId: 'openai'
        }
      }
    )

    rerender({
      paintingId: 'p-wb-fail',
      inputFiles: [],
      files: [makeAttachment('src-ok', '/tmp/ok.png'), makeAttachment('src-bad', '/tmp/bad.png')],
      setFiles,
      inputCapability: 'accept',
      providerId: 'openai'
    })

    let out = { entries: [] as FileEntry[], complete: true }
    await act(async () => {
      out = await result.current.materializeInputs()
    })

    // Contract: an incomplete input set (one chip failed to promote) is reported as
    // `complete: false` so the caller aborts the send. The resolved one is still
    // returned but must go unused.
    expect(out.complete).toBe(false)
    expect(out.entries.map((entry) => entry.id)).toEqual(['fe-ok'])

    // The failing chip is reconciled away and the user is notified.
    expect(toast.error).toHaveBeenCalled()
    const remover = setFiles.mock.calls
      .map((call) => call[0])
      .find((arg): arg is (prev: ComposerAttachment[]) => ComposerAttachment[] => typeof arg === 'function')
    expect(remover).toBeDefined()
    const remaining = remover?.([makeAttachment('src-ok', '/tmp/ok.png'), makeAttachment('src-bad', '/tmp/bad.png')])
    expect(remaining?.map((file) => file.fileTokenSourceId)).toEqual(['src-ok'])
  })

  // CLEAR — a same-painting model switch does not remount, so this effect reconciles
  // switchModel's `inputFiles: []`. Stateful harness so a real setFiles drives `files`.
  interface SwitchProps {
    inputCapability: InputCapability
    providerId: string
  }
  const renderSwitchHarness = (initial: SwitchProps) =>
    renderHook(
      (props: SwitchProps) => {
        const [files, setFiles] = useState<ComposerAttachment[]>([])
        const { materializeInputs } = usePaintingComposerInputFiles({
          paintingId: 'p-switch',
          inputFiles: [],
          files,
          setFiles,
          inputCapability: props.inputCapability,
          providerId: props.providerId
        })
        return { files, setFiles, materializeInputs }
      },
      { initialProps: initial }
    )

  const attachChip = async (result: { current: { setFiles: (f: ComposerAttachment[]) => void } }) => {
    await act(async () => {
      result.current.setFiles([makeAttachment('src-draft', '/tmp/draft.png')])
    })
  }

  it('preserves the draft when switching between two edit models (accept → accept)', async () => {
    const { result, rerender } = renderSwitchHarness({ inputCapability: 'accept', providerId: 'openai' })
    await attachChip(result)
    expect(result.current.files).toHaveLength(1)

    // Same provider, still edit-capable: no clear.
    rerender({ inputCapability: 'accept', providerId: 'openai' })
    expect(result.current.files).toHaveLength(1)
  })

  it('clears the draft when switching to a model that cannot accept images (accept → reject)', async () => {
    const { result, rerender } = renderSwitchHarness({ inputCapability: 'accept', providerId: 'openai' })
    await attachChip(result)
    expect(result.current.files).toHaveLength(1)

    rerender({ inputCapability: 'reject', providerId: 'openai' })
    expect(result.current.files).toEqual([])
    // The cache is reset too, so a stale entry never leaks into the next generation.
    let out = { entries: [makeEntry('leak')] as FileEntry[], complete: false }
    await act(async () => {
      out = await result.current.materializeInputs()
    })
    expect(out.entries).toEqual([])
  })

  it('clears the draft when switching provider', async () => {
    const { result, rerender } = renderSwitchHarness({ inputCapability: 'accept', providerId: 'openai' })
    await attachChip(result)
    expect(result.current.files).toHaveLength(1)

    rerender({ inputCapability: 'accept', providerId: 'gemini' })
    expect(result.current.files).toEqual([])
  })

  it('does not clear on a load blip (accept → unknown → accept)', async () => {
    const { result, rerender } = renderSwitchHarness({ inputCapability: 'accept', providerId: 'openai' })
    await attachChip(result)

    // Model briefly unresolved during a catalog refetch, then resolves back to edit.
    rerender({ inputCapability: 'unknown', providerId: 'openai' })
    rerender({ inputCapability: 'accept', providerId: 'openai' })
    expect(result.current.files).toHaveLength(1)
  })

  it('still detects a support drop across an unknown blip (accept → unknown → reject)', async () => {
    const { result, rerender } = renderSwitchHarness({ inputCapability: 'accept', providerId: 'openai' })
    await attachChip(result)

    rerender({ inputCapability: 'unknown', providerId: 'openai' })
    rerender({ inputCapability: 'reject', providerId: 'openai' })
    expect(result.current.files).toEqual([])
  })

  // A same-painting model switch doesn't run SEED's cleanup. Before the epoch guard,
  // a SEED still awaiting `getPhysicalPath` would resolve
  // after the switch and reinstate the chips, cache and unseeded carry-through that
  // CLEAR had just dropped — handing images to a model that cannot take them.
  const renderRaceHarness = (initial: SwitchProps) =>
    renderHook(
      (props: SwitchProps) => {
        const [files, setFiles] = useState<ComposerAttachment[]>([])
        const { materializeInputs } = usePaintingComposerInputFiles({
          paintingId: 'p-race',
          inputFiles: [makeEntry('fe-race')],
          files,
          setFiles,
          inputCapability: props.inputCapability,
          providerId: props.providerId
        })
        return { files, setFiles, materializeInputs }
      },
      { initialProps: initial }
    )

  const deferPhysicalPath = () => {
    let release!: () => void
    const pending = new Promise<AbsoluteFilePath>((resolve) => {
      release = () => resolve('/p/fe-race.png' as AbsoluteFilePath)
    })
    getPhysicalPath.mockImplementation(() => pending)
    return release
  }

  /** Let the hook's own `await` continuation run before asserting. */
  const flushMicrotasks = async () => {
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
  }

  it('ignores an in-flight SEED that resolves after a model switch cleared the draft', async () => {
    const release = deferPhysicalPath()
    const { result, rerender } = renderRaceHarness({ inputCapability: 'accept', providerId: 'openai' })

    // SEED is parked on getPhysicalPath; the user switches to a generate-only model.
    rerender({ inputCapability: 'reject', providerId: 'openai' })
    expect(result.current.files).toEqual([])

    release()
    await flushMicrotasks()

    expect(result.current.files).toEqual([])
    // Nor may the stale cache / unseeded carry-through leak into the next request.
    let out = { entries: [makeEntry('leak')] as FileEntry[], complete: false }
    await act(async () => {
      out = await result.current.materializeInputs()
    })
    expect(out.entries).toEqual([])
  })

  it('ignores an in-flight SEED that resolves after a provider switch cleared the draft', async () => {
    const release = deferPhysicalPath()
    const { result, rerender } = renderRaceHarness({ inputCapability: 'accept', providerId: 'openai' })

    rerender({ inputCapability: 'accept', providerId: 'gemini' })
    release()
    await flushMicrotasks()

    expect(result.current.files).toEqual([])
  })

  it('keeps images added while saved references are loading', async () => {
    const release = deferPhysicalPath()
    const { result } = renderRaceHarness({ inputCapability: 'accept', providerId: 'openai' })
    await attachChip(result)
    release()
    await flushMicrotasks()
    const { entries } = await result.current.materializeInputs()
    expect(entries.map((entry) => entry.id)).toEqual(['fe-race', 'fe-x'])
  })

  it('still seeds normally when no switch intervenes', async () => {
    // Guards the fix against over-reach: the epoch must only invalidate a SEED that
    // a clear actually superseded, not every deferred one.
    const release = deferPhysicalPath()
    const { result } = renderRaceHarness({ inputCapability: 'accept', providerId: 'openai' })

    release()
    await waitFor(() => expect(result.current.files).toHaveLength(1))
    expect(result.current.files[0].path).toBe('/p/fe-race.png')
  })

  it('skips unsupported image extensions when seeding archived inputFiles', async () => {
    const { result } = renderStatefulHarness('p-seed-filter', [
      makeEntry('fe-avif', 'avif'),
      makeEntry('fe-png', 'png')
    ])
    await waitFor(() => expect(result.current.files.map((file) => file.path)).toEqual(['/p/fe-png.png']))
    expect(getPhysicalPath).toHaveBeenCalledTimes(1)
    expect(getPhysicalPath).toHaveBeenCalledWith({ id: 'fe-png' })
  })

  it('rejects unsupported rich-clipboard attachments pasted from Chat with feedback and aborts incomplete materialize', async () => {
    await i18n.changeLanguage('en-US')
    const toastInfo = vi.spyOn(toast, 'info').mockImplementation(() => '')
    const rich = createComposerRichClipboardContentFromDraft({
      text: '',
      tokens: [
        {
          id: 'file:avif-src',
          kind: 'file',
          label: 'photo.avif',
          index: 0,
          textOffset: 0,
          payload: {
            fileTokenSourceId: 'avif-src',
            type: 'image',
            ext: '.avif',
            name: 'photo.avif',
            origin_name: 'photo.avif',
            size: 128,
            path: '/tmp/photo.avif' as AbsoluteFilePath
          }
        }
      ]
    })
    const fragment = readComposerClipboardFragment(rich?.customFormats?.[COMPOSER_CLIPBOARD_FRAGMENT_MIME] ?? '')
    const override = getComposerClipboardPasteOverride(fragment, { inlineLongText: true, longTextThreshold: 1000 })
    expect(override?.files).toHaveLength(1)

    // Synchronous pre-flush guard: if submit triggers before the effect clears `files`, materialize aborts cleanly.
    const setFilesSpy = vi.fn()
    const { result: direct } = renderHook(() =>
      usePaintingComposerInputFiles({
        paintingId: 'p-clip-sync',
        inputFiles: [],
        files: override!.files,
        setFiles: setFilesSpy,
        inputCapability: 'accept',
        providerId: 'openai'
      })
    )
    let out!: Awaited<ReturnType<typeof direct.current.materializeInputs>>
    await act(async () => {
      out = await direct.current.materializeInputs()
    })
    expect(out).toEqual({ entries: [], complete: false })
    expect(createInternalEntry).not.toHaveBeenCalled()
    expect(toastInfo).toHaveBeenCalledWith('1 file is not supported')

    // Stateful runtime guard: pasting restored AVIF from Chat strips it immediately and preserves only valid PNGs.
    toastInfo.mockClear()
    const { result: stateful } = renderHook(() => {
      const [files, setFiles] = useState<ComposerAttachment[]>([])
      const hook = usePaintingComposerInputFiles({
        paintingId: 'p-clip-stateful',
        inputFiles: [],
        files,
        setFiles,
        inputCapability: 'accept',
        providerId: 'openai'
      })
      return { files, setFiles, ...hook }
    })

    act(() => {
      stateful.current.setFiles([makeAttachment('png-src', '/tmp/valid.png'), ...override!.files])
    })

    await waitFor(() => expect(stateful.current.files.map((file) => file.path)).toEqual(['/tmp/valid.png']))
    expect(toastInfo).toHaveBeenCalledWith('1 file is not supported')

    let materialized!: Awaited<ReturnType<typeof stateful.current.materializeInputs>>
    await act(async () => {
      materialized = await stateful.current.materializeInputs()
    })
    expect(materialized.complete).toBe(true)
    expect(materialized.entries.map((entry) => entry.id)).toEqual(['fe-x'])
    toastInfo.mockRestore()
  })
})
