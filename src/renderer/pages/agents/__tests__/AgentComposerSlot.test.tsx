import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ComposerContextValue } from '@renderer/components/composer/ComposerContext'
import { RealtimeVoiceFloatingPill } from '@renderer/components/voice/RealtimeVoiceFloatingPill'
import { realtimeVoiceService, voiceService, RealtimeVoiceController } from '@renderer/services/voice'
import type { AgentSessionFollowup } from '@shared/ai/agentSessionFollowups'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'

import AgentComposerSlot from '../AgentComposerSlot'

const agentComposerPropsMock = vi.hoisted(() => ({
  last: undefined as any
}))
const rightPanelPresentationMock = vi.hoisted(() => ({ maximized: false }))
const previewInputFileInRightPaneMock = vi.hoisted(() => vi.fn())

vi.mock('@renderer/components/chat/panes/Shell', () => ({
  useRightPanelPresentationMaximized: () => rightPanelPresentationMock.maximized
}))

vi.unmock('@cherrystudio/ui')

async function openCall() {
  const controller = new RealtimeVoiceController()
  const snapshot = { ...controller.getSnapshot(), phase: 'listening' as const }
  vi.spyOn(controller, 'getSnapshot').mockReturnValue(snapshot)
  vi.spyOn(controller, 'start').mockResolvedValue(undefined)
  const setOutputMuted = vi.spyOn(controller, 'setOutputMuted').mockImplementation(() => {})
  const setMuted = vi.spyOn(controller, 'setMuted').mockImplementation(() => {})
  const end = vi.spyOn(controller, 'end').mockResolvedValue({})
  vi.spyOn(voiceService, 'getMicrophoneStatus').mockResolvedValueOnce('granted')
  await realtimeVoiceService.openCall(
    {
      topicId: 'agent-session:session-1',
      modelName: 'GPT Realtime',
      options: { modelId: 'openai::gpt-realtime' }
    },
    () => controller
  )
  return { controller, setOutputMuted, setMuted, end }
}

vi.mock('@renderer/components/composer/variants/AgentComposer', () => ({
  default: (props: any) => {
    agentComposerPropsMock.last = props
    return <div data-testid="agent-composer" />
  },
  MissingAgentHomeComposer: ({
    onAgentChange,
    agentChanging
  }: {
    onAgentChange?: (agentId: string | null) => void | Promise<void>
    agentChanging?: boolean
  }) => (
    <button type="button" disabled={agentChanging} onClick={() => void onAgentChange?.('agent-2')}>
      Select active agent
    </button>
  )
}))

vi.mock('../components/AgentRightPane', () => ({
  useOptionalAgentRightPaneActions: () => ({
    canPreviewInputFileInRightPane: true,
    previewInputFileInRightPane: previewInputFileInRightPaneMock
  })
}))

const session = { id: 'session-1', agentId: 'agent-1' } as AgentSessionEntity

const baseProps = {
  agentId: 'agent-1',
  isMultiSelectMode: false,
  session,
  sessionId: session.id,
  sendMessage: vi.fn(),
  stop: vi.fn(),
  isStreaming: false,
  sendDisabled: true,
  cancelEditing: vi.fn(),
  resendEditedMessage: vi.fn(),
  composerContext: {},
  allowRealtimeVoice: true
}

describe('AgentComposerSlot', () => {
  beforeAll(async () => {
    await i18n.changeLanguage('en-US')
  })

  beforeEach(() => {
    realtimeVoiceService.resetForTest()
    agentComposerPropsMock.last = undefined
    rightPanelPresentationMock.maximized = false
  })

  it('keeps the normal composer interactive below the voice orb and surfaces clickable call controls during permission, question, and edit overrides', async () => {
    const user = userEvent.setup()
    const { setOutputMuted, setMuted, end } = await openCall()
    const { rerender } = render(<AgentComposerSlot {...baseProps} />)
    expect(screen.getByTestId('agent-composer')).toBeVisible()
    const voiceRegion = screen.getByRole('region', { name: 'Realtime conversation' })
    expect(screen.queryByRole('button', { name: 'End conversation' })).not.toBeInTheDocument()

    for (const id of ['permission', 'question']) {
      const composerContext: ComposerContextValue = {
        overrides: [{ id, priority: 100, render: () => <button type="button">{id}</button> }]
      }
      rerender(<AgentComposerSlot {...baseProps} composerContext={composerContext} />)
      expect(screen.getByRole('button', { name: id })).toBeVisible()
      expect(screen.getByRole('region', { name: 'Realtime conversation' })).toBe(voiceRegion)
      expect(screen.getByRole('button', { name: 'Mute audio output' })).toBeEnabled()
      expect(screen.getByRole('button', { name: 'Mute microphone' })).toBeEnabled()
      expect(screen.getByRole('button', { name: 'End conversation' })).toBeEnabled()
    }

    await user.click(screen.getByRole('button', { name: 'Mute audio output' }))
    expect(setOutputMuted).toHaveBeenCalledWith(true)
    await user.click(screen.getByRole('button', { name: 'Mute microphone' }))
    expect(setMuted).toHaveBeenCalledWith(true)

    rerender(
      <AgentComposerSlot
        {...baseProps}
        editing={{
          messageId: 'msg-edit',
          version: 'v1',
          parts: []
        }}
      />
    )
    expect(screen.getByRole('button', { name: 'Mute audio output' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Mute microphone' })).toBeEnabled()
    const endButton = screen.getByRole('button', { name: 'End conversation' })
    expect(endButton).toBeEnabled()

    rerender(<AgentComposerSlot {...baseProps} />)
    expect(screen.queryByRole('button', { name: 'End conversation' })).not.toBeInTheDocument()

    rerender(
      <AgentComposerSlot
        {...baseProps}
        composerContext={{
          overrides: [{ id: 'permission', priority: 100, render: () => <button type="button">approve</button> }]
        }}
      />
    )
    await user.click(screen.getByRole('button', { name: 'End conversation' }))
    await waitFor(() => expect(end).toHaveBeenCalledTimes(1))
  })

  it('does not mount realtime voice dock or enable composer entry when allowRealtimeVoice is omitted', async () => {
    await openCall()
    render(<AgentComposerSlot {...baseProps} allowRealtimeVoice={undefined} />)
    expect(screen.getByTestId('agent-composer')).toBeVisible()
    expect(agentComposerPropsMock.last.allowRealtimeVoice).toBe(false)
    expect(screen.queryByRole('region', { name: 'Realtime conversation' })).not.toBeInTheDocument()
  })

  it('keeps the normal composer interactive while streaming during an active call', async () => {
    await openCall()
    render(<AgentComposerSlot {...baseProps} isStreaming />)
    expect(screen.getByTestId('agent-composer')).toBeVisible()
    expect(agentComposerPropsMock.last.isStreaming).toBe(true)
    expect(screen.getByRole('region', { name: 'Realtime conversation' })).toBeInTheDocument()
  })

  it('keeps mute and hang-up accessible in the floating pill during multi-select and returns in place without opening a duplicate tab', async () => {
    await openCall()
    const onReturn = vi.fn(() => true)
    const unregister = realtimeVoiceService.registerSessionReturn('agent-session:session-1', onReturn)
    const view = (multi: boolean) => (
      <>
        <AgentComposerSlot {...baseProps} isMultiSelectMode={multi} />
        <RealtimeVoiceFloatingPill />
      </>
    )
    try {
      const user = userEvent.setup()
      const { rerender } = render(view(false))
      await waitFor(() => expect(screen.getByRole('region', { name: 'Realtime conversation' })).toBeVisible())
      expect(screen.queryByRole('button', { name: 'Return to voice session' })).not.toBeInTheDocument()
      rerender(view(true))
      await waitFor(() => expect(screen.getByRole('button', { name: 'Return to voice session' })).toBeVisible())
      const returnButton = screen.getByRole('button', { name: 'Return to voice session' })
      expect(screen.getByRole('button', { name: 'End conversation' })).toBeVisible()
      expect(screen.getByRole('button', { name: /^Mute microphone/i })).toBeVisible()
      await user.click(returnButton)
      expect(onReturn).toHaveBeenCalledTimes(1)
      rerender(view(false))
      await waitFor(() =>
        expect(screen.queryByRole('button', { name: 'Return to voice session' })).not.toBeInTheDocument()
      )
    } finally {
      unregister()
    }
  })

  it('lets an unlinked session select an active agent', async () => {
    const user = userEvent.setup()
    const onAgentChange = vi.fn()
    render(<AgentComposerSlot {...baseProps} agentId={undefined} onAgentChange={onAgentChange} />)

    await user.click(screen.getByRole('button', { name: 'Select active agent' }))

    expect(onAgentChange).toHaveBeenCalledWith('agent-2')
  })

  it('keeps a queued draft open when its revision is stale and cancels back to the original composer', async () => {
    vi.mocked(window.api.ipcApi.request)
      .mockResolvedValueOnce({ ok: true, data: false })
      .mockResolvedValueOnce({ ok: true, data: true })
      .mockResolvedValueOnce({ ok: true, data: false })
      .mockResolvedValueOnce({ ok: true, data: true })
    const original = { initialDraft: { text: 'Original composer draft', tokens: [] } }
    const topicId = 'agent-session:session-1'
    const item: AgentSessionFollowup = {
      id: 'queued-1',
      revision: 1,
      parts: [{ type: 'text', text: 'Original queued input' }]
    }
    const parts = [{ type: 'text', text: 'Attempted edit' }]
    render(<AgentComposerSlot {...baseProps} isStreaming sendDisabled={false} composerLaunchOptions={original} />)

    await act(async () => {
      await agentComposerPropsMock.last.onEditQueuedFollowup(topicId, item)
    })
    expect(agentComposerPropsMock.last.launchOptions).toEqual(original)
    await act(async () => {
      await agentComposerPropsMock.last.onEditQueuedFollowup(topicId, item)
    })
    expect(agentComposerPropsMock.last.sendDisabled).toBe(false)
    await act(async () => {
      await agentComposerPropsMock.last.sendMessage(undefined, { body: { userMessageParts: parts } })
    })

    expect(agentComposerPropsMock.last.launchOptions.editing.messageId).toBe(item.id)
    await act(async () => {
      await agentComposerPropsMock.last.launchOptions.editing.onCancel()
    })
    expect(agentComposerPropsMock.last.launchOptions).toEqual(original)
  })
})
