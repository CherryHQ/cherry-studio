import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Activity, useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { AddNewTopicPayload } from '@renderer/components/composer/variants/shared/composerProviderActions'
import { ipcApi } from '@renderer/ipc'
import type { Model, UniqueModelId } from '@shared/data/types/model'

import { ConversationHandoff } from '../ConversationHandoff'
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: vi.fn() } }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@renderer/hooks/useProvider', () => ({
  useProviders: () => ({
    providers: [
      { id: 'provider', name: 'Provider' },
      { id: 'other', name: 'Other Provider' },
      { id: 'alias', name: 'Provider' },
      { id: 'suffix', name: 'Provider (provider)' }
    ]
  }),
  getProviderDisplayName: (provider: { name?: string } | undefined) => provider?.name
}))
const modelId = 'provider::model' as UniqueModelId
const save = vi.fn(async () => '/tmp/handoff.md')
beforeEach(() => {
  vi.clearAllMocks()
  window.api = { file: { save } } as never
  vi.mocked(ipcApi.request).mockResolvedValue('## Goals\nContinue the task')
})
const savedHandoff = () => vi.mocked(ipcApi.request).mock.calls.some(([command]) => command === 'file.save_text')

describe('ConversationHandoff', () => {
  it('lets the user choose a handoff model when several composer models are selected', async () => {
    const models = [
      { id: 'provider::a', name: 'Model A', providerId: 'provider' },
      { id: 'provider::b', name: 'Model B', providerId: 'provider' }
    ] as unknown as Model[]
    render(<ConversationHandoff sessionId="multi-model" hasMessages modelCandidates={models} />)
    expect(screen.getByText('handoff.create')).toBeEnabled()
    fireEvent.click(screen.getByText('handoff.create'))
    // Generation stays unavailable until the user picks the destination model.
    expect(screen.getByText('handoff.generate')).toBeDisabled()
    fireEvent.click(screen.getByText('handoff.model'))
    fireEvent.click(await screen.findByText('Model B | Provider'))
    expect(screen.getByText('handoff.generate')).toBeEnabled()
    fireEvent.click(screen.getByText('handoff.generate'))
    await waitFor(() =>
      expect(ipcApi.request).toHaveBeenCalledWith(
        'ai.handoff.generate',
        expect.objectContaining({ sessionId: 'multi-model', modelId: 'provider::b' })
      )
    )
  })
  it('rejects a retained choice when composer candidates change in the same topic', async () => {
    const models = [
      { id: 'provider::a', name: 'A', providerId: 'provider' },
      { id: 'provider::b', name: 'B', providerId: 'provider' }
    ] as unknown as Model[]
    const { rerender } = render(
      <ConversationHandoff sessionId="changed-candidates" hasMessages modelCandidates={models} />
    )
    fireEvent.click(screen.getByText('handoff.create'))
    fireEvent.click(screen.getByText('handoff.model'))
    fireEvent.click(await screen.findByText('A | Provider'))
    expect(screen.getByText('handoff.generate')).toBeEnabled()
    fireEvent.click(screen.getByText('common.cancel'))
    rerender(
      <ConversationHandoff
        sessionId="changed-candidates"
        hasMessages
        modelCandidates={[models[1], { id: 'other::c', name: 'C', providerId: 'other' } as unknown as Model]}
      />
    )
    fireEvent.click(screen.getByText('handoff.create'))
    expect(screen.getByText('handoff.generate')).toBeDisabled()
    fireEvent.click(screen.getByText('handoff.generate'))
    expect(ipcApi.request).not.toHaveBeenCalled()
  })
  it('distinguishes same-name destinations in picker options and selected value', async () => {
    const models = [
      { id: 'provider::a', name: 'Same', providerId: 'provider' },
      { id: 'other::a', name: 'Same', providerId: 'other' }
    ] as unknown as Model[]
    render(<ConversationHandoff sessionId="provider-labels" hasMessages modelCandidates={models} />)
    fireEvent.click(screen.getByText('handoff.create'))
    fireEvent.click(screen.getByText('handoff.model'))
    expect(await screen.findByText('Same | Provider')).toBeVisible()
    fireEvent.click(screen.getByText('Same | Other Provider'))
    expect(screen.getByText('Same | Other Provider')).toBeVisible()
    fireEvent.click(screen.getByText('handoff.generate'))
    await waitFor(() =>
      expect(ipcApi.request).toHaveBeenCalledWith(
        'ai.handoff.generate',
        expect.objectContaining({ modelId: 'other::a' })
      )
    )
  })
  it('distinguishes duplicate provider and model display names by provider identity', async () => {
    const models = [
      { id: 'provider::a', name: 'Same', providerId: 'provider' },
      { id: 'alias::a', name: 'Same', providerId: 'alias' }
    ] as unknown as Model[]
    render(<ConversationHandoff sessionId="duplicate-provider-labels" hasMessages modelCandidates={models} />)
    fireEvent.click(screen.getByText('handoff.create'))
    fireEvent.click(screen.getByText('handoff.model'))
    expect(await screen.findByText('provider')).toBeVisible()
    fireEvent.click(screen.getByText('alias'))
    expect(screen.getByText('alias')).toBeVisible()
  })
  it('keeps provider identity separate when a third display name imitates an ID suffix', async () => {
    const models = ['provider', 'alias', 'suffix'].map((providerId) => ({
      id: `${providerId}::a`,
      name: 'Same',
      providerId
    })) as unknown as Model[]
    render(<ConversationHandoff sessionId="suffix-collision" hasMessages modelCandidates={models} />)
    fireEvent.click(screen.getByText('handoff.create'))
    fireEvent.click(screen.getByText('handoff.model'))
    for (const id of ['provider', 'alias', 'suffix']) expect(await screen.findByText(id)).toBeVisible()
    fireEvent.click(screen.getByText('suffix'))
    expect(screen.getByText('suffix')).toBeVisible()
    fireEvent.click(screen.getByText('handoff.generate'))
    await waitFor(() =>
      expect(ipcApi.request).toHaveBeenCalledWith(
        'ai.handoff.generate',
        expect.objectContaining({ modelId: 'suffix::a' })
      )
    )
  })
  it('offers at 80% without generating, saving or attaching', () => {
    const onNewTopic = vi.fn()
    const { rerender } = render(
      <ConversationHandoff sessionId="topic" modelId={modelId} hasMessages percentage={79} onNewTopic={onNewTopic} />
    )
    expect(screen.queryByRole('status')).toBeNull()
    rerender(
      <ConversationHandoff sessionId="topic" modelId={modelId} hasMessages percentage={80} onNewTopic={onNewTopic} />
    )
    expect(screen.getByRole('status')).toHaveTextContent('handoff.offer')
    fireEvent.click(screen.getByText('common.close'))
    expect(screen.queryByRole('status')).toBeNull()
    expect(ipcApi.request).not.toHaveBeenCalled()
    expect(savedHandoff()).toBe(false)
    expect(onNewTopic).not.toHaveBeenCalled()
  })
  it('keeps the dismissed offer hidden after a remount for the same session', () => {
    const { unmount } = render(
      <ConversationHandoff sessionId="dismissed-topic" modelId={modelId} hasMessages percentage={85} />
    )
    expect(screen.getByRole('status')).toHaveTextContent('handoff.offer')
    fireEvent.click(screen.getByText('common.close'))
    expect(screen.queryByRole('status')).toBeNull()
    unmount()
    render(<ConversationHandoff sessionId="dismissed-topic" modelId={modelId} hasMessages percentage={85} />)
    expect(screen.queryByRole('status')).toBeNull()
  })
  it('names the single model that will receive the transcript', () => {
    // No picker in this case, so the dialog itself has to identify the recipient.
    render(<ConversationHandoff sessionId="topic" modelId={modelId} modelName="Default Chat Model" hasMessages />)
    fireEvent.click(screen.getByText('handoff.create'))

    expect(screen.getByText(/Default Chat Model/)).toBeInTheDocument()
  })
  it('names the provider that will receive the transcript', () => {
    // A Local Agent has no provider model, so the fallback is the one recipient the user must see.
    render(
      <ConversationHandoff
        sessionId="topic"
        modelId={modelId}
        modelName="Default Chat Model"
        modelProviderId="cherryai"
        hasMessages
      />
    )
    fireEvent.click(screen.getByText('handoff.create'))

    expect(screen.getByText(/cherryai.*Default Chat Model/i)).toBeInTheDocument()
  })
  it('falls back to the model id when no display name is supplied', () => {
    render(<ConversationHandoff sessionId="topic" modelId={modelId} hasMessages />)
    fireEvent.click(screen.getByText('handoff.create'))

    expect(screen.getByText(new RegExp(modelId))).toBeInTheDocument()
  })
  it('requires generation and explicit saving, and exports the edited text', async () => {
    render(<ConversationHandoff sessionId="topic" modelId={modelId} hasMessages />)
    fireEvent.click(screen.getByText('handoff.create'))
    expect(ipcApi.request).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('handoff.generate'))
    const editor = await screen.findByRole('textbox')
    fireEvent.change(editor, { target: { value: 'Reviewed text, no secrets' } })
    fireEvent.click(screen.getByText('handoff.save'))
    await waitFor(() =>
      expect(ipcApi.request).toHaveBeenCalledWith('file.save_text', {
        name: 'conversation-handoff.md',
        content: 'Reviewed text, no secrets'
      })
    )
  })
  it('settles a generation interrupted by a dormant tab when Activity reconnects', async () => {
    const pending = Promise.withResolvers<string>()
    vi.mocked(ipcApi.request).mockReturnValueOnce(pending.promise)
    function Harness() {
      const [visible, setVisible] = useState(true)
      return (
        <>
          <button type="button" onClick={() => setVisible((current) => !current)}>
            toggle
          </button>
          <Activity mode={visible ? 'visible' : 'hidden'}>
            <ConversationHandoff sessionId="dormant-topic" modelId={modelId} hasMessages />
          </Activity>
        </>
      )
    }
    render(<Harness />)
    fireEvent.click(screen.getByText('handoff.create'))
    fireEvent.click(screen.getByText('handoff.generate'))
    await waitFor(() => expect(screen.getByText('common.loading')).toBeInTheDocument())
    // A dormant tab disconnects effects and keeps state, then reconnects them on return.
    fireEvent.click(screen.getByText('toggle'))
    fireEvent.click(screen.getByText('toggle'))
    await waitFor(() => expect(screen.queryByText('common.loading')).not.toBeInTheDocument())
  })

  it('seeds only the reviewed artifact in a fresh same-assistant draft without sending', async () => {
    const onNewTopic = vi.fn<(payload?: AddNewTopicPayload) => Promise<void>>(async () => undefined)
    render(
      <ConversationHandoff
        sessionId="old"
        modelId={modelId}
        assistantId="assistant"
        hasMessages
        onNewTopic={onNewTopic}
      />
    )
    fireEvent.click(screen.getByText('handoff.create'))
    fireEvent.click(screen.getByText('handoff.generate'))
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'Edited handoff' } })
    fireEvent.click(screen.getByText('handoff.new'))
    await waitFor(() => expect(onNewTopic).toHaveBeenCalledTimes(1))
    const payload = onNewTopic.mock.calls[0][0]
    expect(payload?.assistantId).toBe('assistant')
    expect(payload?.handoffDraft?.text).toBe('')
    expect(payload?.handoffDraft?.files).toHaveLength(1)
    expect(payload?.handoffDraft?.files[0]?.blob?.size).toBe(14)
    expect(payload?.handoffDraft?.tokens[0]?.id).toBe(`file:${payload?.handoffDraft?.files[0]?.fileTokenSourceId}`)
    expect(savedHandoff()).toBe(false)
  })
  it('keeps a handoff from an unlinked topic unlinked in the new-topic payload', async () => {
    const onNewTopic = vi.fn<(payload?: AddNewTopicPayload) => Promise<void>>(async () => undefined)
    render(<ConversationHandoff sessionId="old" modelId={modelId} hasMessages onNewTopic={onNewTopic} />)
    fireEvent.click(screen.getByText('handoff.create'))
    fireEvent.click(screen.getByText('handoff.generate'))
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'Edited handoff' } })
    fireEvent.click(screen.getByText('handoff.new'))
    await waitFor(() => expect(onNewTopic).toHaveBeenCalledTimes(1))
    // Explicit null, never undefined: the resolver must not link a route,
    // last-used or first assistant to an unlinked source topic.
    expect(onNewTopic.mock.calls[0][0]?.assistantId).toBeNull()
  })
  it('ignores late generation after cancel and aborts the request', async () => {
    let resolve!: (value: string) => void
    vi.mocked(ipcApi.request).mockImplementationOnce(
      () =>
        new Promise<string>((done) => {
          resolve = done
        })
    )
    render(<ConversationHandoff sessionId="topic" modelId={modelId} hasMessages />)
    fireEvent.click(screen.getByText('handoff.create'))
    fireEvent.click(screen.getByText('handoff.generate'))
    fireEvent.click(screen.getByText('common.cancel'))
    resolve('late private draft')
    fireEvent.click(screen.getByText('handoff.create'))
    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull())
    expect(ipcApi.request).toHaveBeenCalledWith('ai.text.abort', expect.anything())
    expect(savedHandoff()).toBe(false)
  })
  it('aborts the old session request and never shows its late draft in the new session', async () => {
    const late = Promise.withResolvers<string>()
    vi.mocked(ipcApi.request).mockReturnValueOnce(late.promise)
    const { rerender } = render(<ConversationHandoff sessionId="first" modelId={modelId} hasMessages />)
    fireEvent.click(screen.getByText('handoff.create'))
    fireEvent.click(screen.getByText('handoff.generate'))
    rerender(<ConversationHandoff sessionId="second" modelId={modelId} hasMessages />)
    expect(ipcApi.request).toHaveBeenCalledWith('ai.text.abort', { requestId: expect.any(String) })
    await act(async () => late.resolve('late private draft'))
    fireEvent.click(screen.getByText('handoff.create'))
    expect(screen.queryByRole('textbox')).toBeNull()
    fireEvent.click(screen.getByText('handoff.generate'))
    expect(await screen.findByRole('textbox')).toHaveValue('## Goals\nContinue the task')
  })
  it('keeps errors retryable and has no controls for empty conversations', async () => {
    const { rerender } = render(<ConversationHandoff sessionId="empty" modelId={modelId} hasMessages={false} />)
    expect(screen.queryByRole('button')).toBeNull()
    rerender(<ConversationHandoff sessionId="topic" modelId={modelId} hasMessages />)
    vi.mocked(ipcApi.request).mockRejectedValueOnce(new Error('provider'))
    fireEvent.click(screen.getByText('handoff.create'))
    fireEvent.click(screen.getByText('handoff.generate'))
    expect(await screen.findByRole('alert')).toHaveTextContent('handoff.error')
    fireEvent.click(screen.getByText('handoff.generate'))
    expect(await screen.findByRole('textbox')).toBeVisible()
    expect(savedHandoff()).toBe(false)
  })
})
