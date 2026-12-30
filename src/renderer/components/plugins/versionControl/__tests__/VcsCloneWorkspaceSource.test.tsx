import { versionControlPublication, previewClone, cloneRejection } from '@test-helpers/renderer/versionControl'
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { InputHTMLAttributes, LabelHTMLAttributes } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import type { VcsCloneProgress } from '@cherrystudio/protocol/domain/version-control'
import type { AgentWorkspaceSourceDraft } from '@renderer/utils/agentPluginSlots'

import { VcsCloneWorkspaceSource } from '../VcsCloneWorkspaceSource'

const mockPreview = vi.fn()
const mockPreflightClone = vi.fn()
const mockClone = vi.fn()
const mockUnsubscribe = vi.fn()
const mockTranslate = vi.fn((key: string) => key)
const eventListeners = new Map<string, Set<(payload: unknown) => void>>()

const mockRpcClient = {
  repo: {
    preview: (...args: unknown[]) => mockPreview(...args),
    preflightClone: (...args: unknown[]) => mockPreflightClone(...args),
    clone: (...args: unknown[]) => mockClone(...args)
  }
}

vi.mock('@renderer/hooks/plugins/pluginScope', () => ({
  usePluginRpcClient: () => mockRpcClient,
  usePluginEventSubscriber: () => (event: string, handler: (payload: unknown) => void) => {
    const bucket = eventListeners.get(event) ?? new Set()
    bucket.add(handler)
    eventListeners.set(event, bucket)
    return () => {
      bucket.delete(handler)
      mockUnsubscribe(event)
    }
  },
  usePluginTranslation: () => ({ t: mockTranslate })
}))

vi.mock('@cherrystudio/ui', () => ({
  Input: (props: InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
  Label: ({ children, ...props }: LabelHTMLAttributes<HTMLLabelElement>) => <label {...props}>{children}</label>
}))

describe('VcsCloneWorkspaceSource', () => {
  beforeEach(() => {
    eventListeners.clear()
    mockPreview.mockImplementation(async ({ url, branch }) =>
      previewClone('/Users/jd/.cherrystudio/repos', url, branch)
    )
    mockPreflightClone.mockResolvedValue({
      status: 'clone',
      targetPath: '/Users/jd/.cherrystudio/repos/CherryHQ/cherry-studio',
      defaultName: 'cherry-studio'
    })
    mockClone.mockResolvedValue({
      path: '/Users/jd/.cherrystudio/repos/CherryHQ/cherry-studio',
      reused: false,
      defaultName: 'cherry-studio'
    })
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    vi.clearAllMocks()
    mockTranslate.mockReset()
  })

  it('derives suggested name and target path for valid remotes and delegates clone with abort signal', async () => {
    const draftRef: { current: AgentWorkspaceSourceDraft | null } = { current: null }
    render(
      <VcsCloneWorkspaceSource
        progressEvent="example.clone.progress"
        disabled={false}
        onDraftChange={(draft) => {
          draftRef.current = draft
        }}
      />
    )

    await waitFor(() => expect(screen.getByText('/Users/jd/.cherrystudio/repos')).toBeTruthy())
    expect(draftRef.current?.canSubmit).toBe(false)

    fireEvent.change(screen.getByLabelText('workspace.source.clone.url_label'), {
      target: { value: 'https://github.com/CherryHQ/cherry-studio.git' }
    })

    await waitFor(() => expect(draftRef.current?.canSubmit).toBe(true))
    expect(draftRef.current).toMatchObject({
      canSubmit: true,
      suggestedName: 'cherry-studio',
      targetPathPreview: '/Users/jd/.cherrystudio/repos/CherryHQ/cherry-studio'
    })
    expect(screen.getByText('/Users/jd/.cherrystudio/repos/CherryHQ/cherry-studio')).toBeTruthy()

    fireEvent.change(screen.getByLabelText('workspace.source.clone.branch_label'), {
      target: { value: 'feat/test-branch' }
    })

    await waitFor(() => expect(draftRef.current?.canSubmit).toBe(true))
    const controller = new AbortController()
    const prepared = await draftRef.current!.prepare(controller.signal)
    expect(mockClone).toHaveBeenCalledWith(
      {
        url: 'https://github.com/CherryHQ/cherry-studio.git',
        branch: 'feat/test-branch'
      },
      { signal: controller.signal }
    )
    expect(prepared).toEqual({
      path: '/Users/jd/.cherrystudio/repos/CherryHQ/cherry-studio',
      suggestedName: 'cherry-studio'
    })
  })

  it('disables a stale draft while a new preview is pending and ignores superseded replies', async () => {
    const onDraftChange = vi.fn<(draft: AgentWorkspaceSourceDraft) => void>()
    render(
      <VcsCloneWorkspaceSource progressEvent="example.clone.progress" disabled={false} onDraftChange={onDraftChange} />
    )
    const field = screen.getByLabelText('workspace.source.clone.url_label')
    const preview = (name: string) => ({
      root: '/workspace',
      repository: { name, url: name, key: name, path: '/workspace/' + name }
    })
    let finish!: (value: unknown) => void
    mockPreview
      .mockResolvedValueOnce(preview('first'))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve
          })
      )
      .mockResolvedValueOnce(preview('last'))
    fireEvent.change(field, { target: { value: 'first' } })
    await waitFor(() => expect(onDraftChange.mock.lastCall?.[0].suggestedName).toBe('first'))
    fireEvent.change(field, { target: { value: 'second' } })
    expect(onDraftChange.mock.lastCall?.[0].canSubmit).toBe(false)
    fireEvent.change(field, { target: { value: 'last' } })
    await waitFor(() => expect(onDraftChange.mock.lastCall?.[0].suggestedName).toBe('last'))
    await act(async () => finish(preview('second')))
    expect(onDraftChange.mock.lastCall?.[0].suggestedName).toBe('last')
  })

  it('scopes non-github SSH remotes by host directory and rejects unsafe URLs or branch names', async () => {
    const draftRef: { current: AgentWorkspaceSourceDraft | null } = { current: null }
    render(
      <VcsCloneWorkspaceSource
        progressEvent="example.clone.progress"
        disabled={false}
        onDraftChange={(draft) => {
          draftRef.current = draft
        }}
      />
    )

    await waitFor(() => expect(mockPreview).toHaveBeenCalledOnce())

    const urlInput = screen.getByLabelText('workspace.source.clone.url_label')
    const branchInput = screen.getByLabelText('workspace.source.clone.branch_label')

    fireEvent.change(urlInput, { target: { value: 'git@git.example.com:team/app.git' } })
    await waitFor(() => expect(draftRef.current?.canSubmit).toBe(true))
    expect(draftRef.current).toMatchObject({
      canSubmit: true,
      suggestedName: 'app',
      targetPathPreview: '/Users/jd/.cherrystudio/repos/git.example.com/team/app'
    })

    fireEvent.change(branchInput, { target: { value: '--upload-pack=bad' } })
    expect(await screen.findByText('workspace.source.clone.invalid_branch')).toBeTruthy()
    expect(draftRef.current?.canSubmit).toBe(false)

    fireEvent.change(branchInput, { target: { value: '' } })
    await waitFor(() => expect(draftRef.current?.canSubmit).toBe(true))

    fireEvent.change(urlInput, { target: { value: 'file:///tmp/local-repo' } })
    expect(await screen.findByText('workspace.source.clone.invalid_url')).toBeTruthy()
    expect(draftRef.current?.canSubmit).toBe(false)
    await expect(draftRef.current!.prepare(new AbortController().signal)).rejects.toThrow(
      'workspace.source.clone.invalid_url'
    )
  })

  it('lists the accepted HTTP scheme in the invalid repository URL hint', async () => {
    const catalog = versionControlPublication.declaration.i18n!['en-us']
    mockTranslate.mockImplementation((key) => catalog[key] ?? key)
    const user = userEvent.setup()
    const onDraftChange = vi.fn<(draft: AgentWorkspaceSourceDraft) => void>()
    render(
      <VcsCloneWorkspaceSource progressEvent="example.clone.progress" disabled={false} onDraftChange={onDraftChange} />
    )

    await screen.findByText('/Users/jd/.cherrystudio/repos')
    const urlInput = screen.getByRole('textbox', { name: 'Repository URL' })
    await user.type(urlInput, 'http://git.example.com/team/app.git')
    expect(onDraftChange.mock.lastCall?.[0].canSubmit).toBe(true)

    await user.clear(urlInput)
    await user.type(urlInput, 'not-a-url')
    expect(onDraftChange.mock.lastCall?.[0].canSubmit).toBe(false)
    expect(screen.getByText(/^Enter a valid Git remote URL/).textContent).toContain('http://')
  })

  it('probes the GitHub owner avatar only on URL blur and clears stale icons on edit', async () => {
    const probedImages: Array<{
      src: string
      naturalWidth: number
      onload: (() => void) | null
      onerror: (() => void) | null
    }> = []

    class MockImage {
      referrerPolicy = ''
      naturalWidth = 64
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      private _src = ''

      constructor() {
        probedImages.push(this)
      }

      get src() {
        return this._src
      }
      set src(next: string) {
        this._src = next
      }
    }

    vi.stubGlobal('Image', MockImage)

    const draftRef: { current: AgentWorkspaceSourceDraft | null } = { current: null }
    render(
      <VcsCloneWorkspaceSource
        progressEvent="example.clone.progress"
        disabled={false}
        onDraftChange={(draft) => {
          draftRef.current = draft
        }}
      />
    )
    await waitFor(() => expect(mockPreview).toHaveBeenCalledOnce())

    const urlInput = screen.getByLabelText('workspace.source.clone.url_label')

    // Typing alone must not fire an avatar probe before blur.
    fireEvent.change(urlInput, { target: { value: 'https://github.com/lobehub/lobehub' } })
    expect(probedImages).toHaveLength(0)
    expect(draftRef.current?.suggestedIcon).toBeUndefined()

    // Blur starts the avatar probe; resolving onload exposes suggestedIcon on draft & prepare.
    fireEvent.blur(urlInput)
    await waitFor(() => expect(probedImages).toHaveLength(1))
    expect(probedImages[0].src).toBe('https://github.com/lobehub.png?size=64')
    act(() => {
      probedImages[0].onload?.()
    })

    expect(draftRef.current?.suggestedIcon).toBe('url:https://github.com/lobehub.png?size=64')
    const prepared = await draftRef.current!.prepare(new AbortController().signal)
    expect(prepared.suggestedIcon).toBe('url:https://github.com/lobehub.png?size=64')

    // Editing the URL clears the stale icon and failed blur probes leave it unset.
    fireEvent.change(urlInput, { target: { value: 'https://github.com/unknown-org/repo' } })
    expect(draftRef.current?.suggestedIcon).toBeUndefined()

    fireEvent.blur(urlInput)
    await waitFor(() => expect(probedImages).toHaveLength(2))
    act(() => {
      probedImages[1].onerror?.()
    })
    expect(draftRef.current?.suggestedIcon).toBeUndefined()

    // Non-GitHub remotes do not probe GitHub avatars on blur.
    fireEvent.change(urlInput, { target: { value: 'git@git.example.com:team/app.git' } })
    fireEvent.blur(urlInput)
    await waitFor(() => expect(draftRef.current?.suggestedName).toBe('app'))
    expect(probedImages).toHaveLength(2)
  })

  async function preflightWithError(error: PluginError) {
    const draftRef: { current: AgentWorkspaceSourceDraft | null } = { current: null }
    render(
      <VcsCloneWorkspaceSource
        progressEvent="example.clone.progress"
        disabled={false}
        initialState={{ url: 'https://git.example.com/team/app.git', branch: 'qa/release' }}
        onDraftChange={(draft) => {
          draftRef.current = draft
        }}
      />
    )
    await waitFor(() => expect(draftRef.current?.canSubmit).toBe(true))
    mockPreflightClone.mockImplementationOnce(async () => cloneRejection(error, 'qa/release'))
    return draftRef.current!.preflight!(new AbortController().signal)
  }

  it.each(['tag_not_branch', 'branch_not_found'])('localizes %s during preflight', async (reason) => {
    const error = new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'fallback', { data: { reason } })
    const key = `workspace.source.clone.error.${reason}`
    await expect(preflightWithError(error)).resolves.toEqual({ status: 'rejected', message: key })
    expect(mockTranslate).toHaveBeenCalledWith(key, { branch: 'qa/release' })
  })

  it.each([PluginErrorCode.CONFLICT, PluginErrorCode.CANCELLED])('propagates %s during preflight', async (code) => {
    const error = new PluginError(code)
    await expect(preflightWithError(error)).rejects.toBe(error)
  })

  it('supports background execution, preflight ready/clone, initialState restoration, and scoped clone progress events', async () => {
    const draftRef: { current: AgentWorkspaceSourceDraft | null } = { current: null }
    render(
      <VcsCloneWorkspaceSource
        progressEvent="example.clone.progress"
        disabled={false}
        initialState={{ url: 'https://github.com/CherryHQ/cherry-studio.git', branch: 'main' }}
        onDraftChange={(draft) => {
          draftRef.current = draft
        }}
      />
    )

    await waitFor(() => expect(mockPreview).toHaveBeenCalledOnce())
    expect(screen.getByLabelText<HTMLInputElement>('workspace.source.clone.url_label').value).toBe(
      'https://github.com/CherryHQ/cherry-studio.git'
    )
    expect(screen.getByLabelText<HTMLInputElement>('workspace.source.clone.branch_label').value).toBe('main')
    await waitFor(() => expect(draftRef.current?.canSubmit).toBe(true))
    expect(draftRef.current).toMatchObject({
      canSubmit: true,
      executionMode: 'background',
      formState: { url: 'https://github.com/CherryHQ/cherry-studio.git', branch: 'main' }
    })

    // Preflight -> background when repo must be cloned
    const bgPreflight = await draftRef.current!.preflight!(new AbortController().signal)
    expect(bgPreflight).toEqual({ status: 'background' })

    // Preflight -> ready when already cloned locally
    mockPreflightClone.mockResolvedValueOnce({
      status: 'ready',
      path: '/Users/jd/.cherrystudio/repos/CherryHQ/cherry-studio',
      defaultName: 'cherry-studio'
    })
    const readyPreflight = await draftRef.current!.preflight!(new AbortController().signal)
    expect(readyPreflight).toEqual({
      status: 'ready',
      path: '/Users/jd/.cherrystudio/repos/CherryHQ/cherry-studio',
      suggestedName: 'cherry-studio'
    })

    // Prepare with operationId filters events and unsubscribes on settle
    let resolveClone!: (value: { path: string; reused: boolean; defaultName: string }) => void
    mockClone.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveClone = resolve
        })
    )
    const reported: unknown[] = []
    const controller = new AbortController()
    const preparePromise = draftRef.current!.prepare(controller.signal, {
      signal: controller.signal,
      operationId: 'op-vcs-1',
      reportProgress: (update) => reported.push(update)
    })

    await waitFor(() => expect(resolveClone).toBeDefined())
    const emit = (payload: VcsCloneProgress) => {
      for (const listener of eventListeners.get('example.clone.progress') ?? []) {
        listener(payload)
      }
    }
    emit({ operationId: 'op-other', statusLine: 'ignore', percent: 10 })
    emit({
      operationId: 'op-vcs-1',
      statusLine: 'Receiving objects:  40%',
      percent: 40,
      logLines: ['Cloning into repo...']
    })

    expect(reported).toEqual([
      { statusLine: 'Receiving objects:  40%', percent: 40, logLines: ['Cloning into repo...'] }
    ])

    resolveClone({
      path: '/Users/jd/.cherrystudio/repos/CherryHQ/cherry-studio',
      reused: false,
      defaultName: 'cherry-studio'
    })
    await expect(preparePromise).resolves.toMatchObject({
      path: '/Users/jd/.cherrystudio/repos/CherryHQ/cherry-studio',
      suggestedName: 'cherry-studio'
    })
    expect(mockClone).toHaveBeenLastCalledWith(
      { url: 'https://github.com/CherryHQ/cherry-studio.git', branch: 'main', operationId: 'op-vcs-1' },
      { signal: controller.signal }
    )
    expect(mockUnsubscribe).toHaveBeenCalledWith('example.clone.progress')
  })
})
