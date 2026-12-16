import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { useEffect } from 'react'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { CommandContextKeyProvider, CommandProvider } from '@renderer/components/command'
import { TabsContext, type TabsContextValue } from '@renderer/hooks/tab'
import { useActiveRealtimeVoice } from '@renderer/hooks/useRealtimeVoice'
import type { RealtimeVoiceSnapshot } from '@renderer/services/voice'
import { realtimeVoiceService } from '@renderer/services/voice'
import type * as VoiceServiceModule from '@renderer/services/voice/VoiceService'

import { RealtimeVoiceDock } from '../RealtimeVoiceDock'
import { RealtimeVoiceFloatingPill } from '../RealtimeVoiceFloatingPill'
import { advanceVoiceEnvelope, sampleAnalyserLevel, voiceBarScale } from '../voiceAudioEnvelope'
import { formatCompactDuration, VoiceSessionMarker } from '../VoiceTranscriptCard'
import {
  advanceTranscriptReveal,
  isSameUtteranceContinuation,
  resolveActiveVoiceCaption
} from '../voiceTranscriptReveal'

vi.unmock('@cherrystudio/ui')

const initial: RealtimeVoiceSnapshot = {
  phase: 'idle',
  supportsWork: false,
  muted: false,
  outputMuted: false,
  outputDeviceId: null,
  turns: [],
  userTranscript: '',
  assistantTranscript: ''
}

const runtime = vi.hoisted(() => ({
  getSessionId: vi.fn((): string | undefined => 'rt-session-1'),
  start: vi.fn(async () => {}),
  end: vi.fn(async () => ({})),
  setMuted: vi.fn(),
  setOutputMuted: vi.fn(),
  setOutput: vi.fn(async () => {}),
  setMicrophone: vi.fn(async () => {}),
  interrupt: vi.fn(async () => {}),
  sendText: vi.fn(async () => {}),
  handOffToAgent: vi.fn(async () => true),
  stopWork: vi.fn(async () => {})
}))
const hoisted = vi.hoisted(() => {
  const listeners = new Set<() => void>()
  let state: RealtimeVoiceSnapshot = {
    phase: 'idle',
    supportsWork: false,
    muted: false,
    outputMuted: false,
    outputDeviceId: null,
    turns: [],
    userTranscript: '',
    assistantTranscript: ''
  }
  class FakeController {
    subscribe = (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
    getSnapshot = () => state
    getSessionId = runtime.getSessionId
    start = runtime.start
    end = runtime.end
    setMuted = runtime.setMuted
    setOutputMuted = runtime.setOutputMuted
    setOutputDevice = runtime.setOutput
    setMicrophoneDevice = runtime.setMicrophone
    interrupt = runtime.interrupt
    sendText = runtime.sendText
    handOffToAgent = runtime.handOffToAgent
    stopWork = runtime.stopWork
  }
  return {
    FakeController,
    listeners,
    setState(next: RealtimeVoiceSnapshot) {
      state = next
    },
    getState: () => state
  }
})
const media = vi.hoisted(() => ({
  micStatus: vi.fn(async () => 'granted'),
  openMicSettings: vi.fn(async () => {}),
  endRealtime: vi.fn(async () => ({}))
}))
const toastMocks = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }))

function update(patch: Partial<RealtimeVoiceSnapshot>) {
  act(() => {
    hoisted.setState({ ...hoisted.getState(), ...patch })
    for (const listener of hoisted.listeners) listener()
  })
}

vi.mock('@renderer/services/voice/RealtimeVoiceController', () => ({
  RealtimeVoiceController: hoisted.FakeController
}))
vi.mock('@renderer/services/voice/VoiceService', async (importOriginal) => {
  const original = await importOriginal<typeof VoiceServiceModule>()
  return {
    ...original,
    voiceService: {
      getMicrophoneStatus: media.micStatus,
      openMicrophoneSettings: media.openMicSettings,
      endRealtime: media.endRealtime
    }
  }
})
vi.mock('@renderer/services/toast', () => ({ toast: { error: toastMocks.error, success: toastMocks.success } }))

const topicId = 'agent-session:sess-1'
const options = { topicId, modelId: 'openai::gpt-realtime' as const }

beforeAll(async () => {
  await i18n.changeLanguage('en-US')
  const scroll = vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
  return () => scroll.mockRestore()
})

beforeEach(() => {
  MockUsePreferenceUtils.resetMocks()
  realtimeVoiceService.resetForTest()
  hoisted.setState(initial)
  hoisted.listeners.clear()
  for (const mock of Object.values(runtime)) mock.mockClear()
  runtime.getSessionId.mockReturnValue('rt-session-1')
  runtime.start.mockImplementation(async () => update({ phase: 'listening' }))
  for (const mock of Object.values(media)) mock.mockClear()
  media.endRealtime.mockResolvedValue({})
  toastMocks.error.mockClear()
  toastMocks.success.mockClear()
  media.micStatus.mockResolvedValue('granted')
})

function DockHost({ id = topicId, showSession = true }: { id?: string; showSession?: boolean }) {
  const active = useActiveRealtimeVoice(showSession ? id : undefined)
  const activeId = active?.id
  useEffect(() => {
    if (!activeId) return
    return realtimeVoiceService.registerSessionVisible(activeId)
  }, [activeId])
  return (
    <CommandContextKeyProvider>
      <CommandProvider>
        {active && !active.minimized && <RealtimeVoiceDock call={active} />}
        <RealtimeVoiceFloatingPill />
      </CommandProvider>
    </CommandContextKeyProvider>
  )
}

async function openDockSession(callTopicId = topicId) {
  const user = userEvent.setup()
  await realtimeVoiceService.openCall({
    topicId: callTopicId,
    agentName: 'Cherry Assistant',
    modelName: 'GPT Realtime',
    vendorId: 'openai',
    providerName: 'OpenAI',
    options: { ...options, topicId: callTopicId }
  })
  const call = realtimeVoiceService.getSnapshot()!
  const result = render(<DockHost id={callTopicId} />)
  await waitFor(() => expect(runtime.start).toHaveBeenCalledTimes(1))
  await waitFor(() => expect(screen.getByRole('region', { name: 'Realtime conversation' })).toBeVisible())
  return { user, call, ...result }
}

describe('voiceAudioEnvelope', () => {
  it('responds to input levels with a quicker attack than release and a stronger center', () => {
    const idle = { level: 0, peak: 0, time: 0 }
    const attack = advanceVoiceEnvelope(idle, 0.05, 1)
    const release = advanceVoiceEnvelope(attack, 0.05, 0)
    expect(attack.level).toBeGreaterThan(0.5)
    expect(release.level).toBeGreaterThan(0.4)
    expect(release.peak).toBeGreaterThanOrEqual(release.level)
    expect(voiceBarScale('listening', attack, 4, 9)).toBeGreaterThan(voiceBarScale('listening', attack, 0, 9))
    expect(voiceBarScale('speaking', idle, 4, 9)).toBeGreaterThan(voiceBarScale('listening', idle, 4, 9))

    const fakeAnalyser = {
      fftSize: 8,
      getByteTimeDomainData(target: Uint8Array) {
        target.fill(192)
      }
    } as unknown as AnalyserNode
    expect(sampleAnalyserLevel(fakeAnalyser, new Uint8Array(8))).toBeGreaterThan(0.5)
  })
})

describe('RealtimeVoiceDock and RealtimeVoiceFloatingPill', () => {
  it('shows connecting state, ready listening prompt, live captions, and work controls', async () => {
    const { user, unmount } = await openDockSession()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Realtime conversation' })).toBeVisible()
    expect(screen.getByText('Cherry Assistant')).toBeVisible()
    expect(screen.getByRole('timer')).toBeVisible()
    expect(screen.getByText('Listening. Ask anything.')).toBeVisible()

    update({ phase: 'connecting' })
    expect(screen.getByText('Connecting voice session…')).toBeVisible()

    update({
      phase: 'speaking',
      supportsWork: true,
      workState: { status: 'started', summary: 'Running test suite' },
      turns: [{ id: 't-1', role: 'user', text: 'Run the test suite and check lint', timestamp: 1 }],
      assistantTranscript: 'I started the tests for you'
    })

    expect(screen.getByText('I started the tests for you')).toBeVisible()
    expect(
      screen.queryByRole('button', { name: 'Stop the active run and cancel queued tasks' })
    ).not.toBeInTheDocument()

    expect(screen.queryByRole('button', { name: 'Send to session' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Call settings' }))
    runtime.handOffToAgent.mockResolvedValueOnce(false)
    await user.click(screen.getByRole('button', { name: 'Send to session' }))
    expect(runtime.handOffToAgent).toHaveBeenCalledTimes(1)
    const dock = screen.getByRole('region', { name: 'Realtime conversation' })
    await waitFor(() => expect(within(dock).getByRole('alert')).toBeVisible())
    expect(screen.getByRole('button', { name: 'Send to session' })).toBeEnabled()

    runtime.handOffToAgent.mockResolvedValueOnce(true)
    await user.click(screen.getByRole('button', { name: 'Send to session' }))
    expect(await screen.findByRole('button', { name: 'Sent to session' })).toBeDisabled()
    unmount()
    render(<DockHost />)
    await user.click(screen.getByRole('button', { name: 'Call settings' }))
    expect(screen.getByRole('button', { name: 'Sent to session' })).toBeDisabled()
  })

  it('uses only the current speaker’s audio, even while the microphone is muted', async () => {
    await openDockSession()
    const input = { fftSize: 8, getByteTimeDomainData: vi.fn() }
    const output = { fftSize: 8, getByteTimeDomainData: vi.fn() }
    update({ inputAnalyser: input as unknown as AnalyserNode, outputAnalyser: output as unknown as AnalyserNode })
    await waitFor(() => expect(input.getByteTimeDomainData).toHaveBeenCalled())
    expect(output.getByteTimeDomainData).not.toHaveBeenCalled()
    input.getByteTimeDomainData.mockClear()
    update({ phase: 'speaking', muted: true })
    await waitFor(() => expect(output.getByteTimeDomainData).toHaveBeenCalled())
    expect(input.getByteTimeDomainData).not.toHaveBeenCalled()
  })

  it('supports Alt+M mic mute, speaker output mute, interrupt, and never hangs up on Escape', async () => {
    const { user } = await openDockSession()
    const shortcut = { altKey: true, code: 'KeyM', key: 'µ' }
    update({ phase: 'reconnecting' })
    fireEvent.keyDown(document.body, shortcut)
    expect(screen.getByText('Reconnecting… Your transcript will stay here.')).toBeVisible()

    update({ phase: 'speaking' })
    await user.keyboard('m ')
    for (const guard of [{ ctrlKey: true }, { metaKey: true }, { repeat: true }, { isComposing: true }]) {
      fireEvent.keyDown(document.body, { ...shortcut, ...guard })
    }
    expect(runtime.setMuted).not.toHaveBeenCalled()
    expect(runtime.interrupt).not.toHaveBeenCalled()

    fireEvent.keyDown(document.body, shortcut)
    expect(runtime.setMuted).toHaveBeenCalledWith(true)
    update({ muted: true })
    expect(screen.getByRole('button', { name: 'Unmute microphone' })).toBeVisible()
    fireEvent.keyDown(document.body, shortcut)
    expect(runtime.setMuted).toHaveBeenLastCalledWith(false)

    await user.click(screen.getByRole('button', { name: 'Mute audio output' }))
    expect(runtime.setOutputMuted).toHaveBeenCalledWith(true)
    update({ outputMuted: true })
    await user.click(screen.getByRole('button', { name: 'Unmute audio output' }))
    expect(runtime.setOutputMuted).toHaveBeenLastCalledWith(false)

    await user.click(screen.getByRole('button', { name: 'Interrupt response' }))
    expect(runtime.interrupt).toHaveBeenCalledOnce()

    await user.click(screen.getByRole('button', { name: 'Call settings' }))
    expect(screen.getByRole('dialog')).toBeVisible()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    await user.keyboard('{Escape}')
    expect(runtime.end).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'End conversation' }))
    await waitFor(() => expect(runtime.end).toHaveBeenCalledOnce())
    expect(realtimeVoiceService.getSnapshot()).toBeUndefined()
  })

  it('minimizes into the bottom-right global floating pill and returns to the voice session when navigated away', async () => {
    const openTab = vi.fn(() => 'tab-1')
    const tabsValue = {
      tabs: [],
      activeTabId: 'tab-1',
      activeTab: undefined,
      isLoading: false,
      addTab: vi.fn(),
      closeTab: vi.fn(),
      closeTabs: vi.fn(),
      setActiveTab: vi.fn(),
      updateTab: vi.fn(),
      openTab,
      pinTab: vi.fn(),
      unpinTab: vi.fn(),
      reorderTabs: vi.fn(),
      detachTab: vi.fn(),
      attachTab: vi.fn()
    } as TabsContextValue

    const user = userEvent.setup()
    await realtimeVoiceService.openCall({
      topicId,
      agentName: 'Cherry Assistant',
      modelName: 'GPT Realtime',
      vendorId: 'openai',
      providerName: 'OpenAI',
      options
    })

    const { rerender } = render(
      <TabsContext value={tabsValue}>
        <DockHost showSession />
      </TabsContext>
    )

    // Minimize the inline panel -> floating mini-pill appears without ending the call.
    await user.click(screen.getByRole('button', { name: 'Minimize voice panel' }))
    expect(screen.queryByText('Listening. Ask anything.')).not.toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Mute microphone' })).toBeVisible())
    expect(screen.getByRole('button', { name: 'End conversation' })).toBeVisible()

    // Quick mute from the floating pill works.
    await user.click(screen.getByRole('button', { name: 'Mute microphone' }))
    expect(runtime.setMuted).toHaveBeenCalledWith(true)

    // Expanding from the floating pill on the same view restores the card without opening a duplicate tab.
    await user.click(screen.getAllByRole('button', { name: 'Expand voice panel' })[0])
    await waitFor(() => expect(screen.getByText('Listening. Ask anything.')).toBeVisible())

    // Navigating away from the session keeps the single-instance call alive and shows the return-to-session pill.
    rerender(
      <TabsContext value={tabsValue}>
        <DockHost showSession={false} />
      </TabsContext>
    )
    const returnButtons = await screen.findAllByRole('button', { name: 'Return to voice session' })
    await waitFor(() => expect(returnButtons[0]).toBeVisible())
    await user.click(returnButtons[0])
    expect(openTab).toHaveBeenCalledWith('/app/agents?sessionId=sess-1')

    // Quick red close ends the call immediately from any screen.
    await user.click(screen.getByRole('button', { name: 'End conversation' }))
    await waitFor(() => expect(runtime.end).toHaveBeenCalledOnce())
    expect(realtimeVoiceService.getSnapshot()).toBeUndefined()
  })

  it('switches devices immediately and saves language and sensitivity for the next call', async () => {
    const previous = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices')
    const pointerCapture = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'hasPointerCapture')
    const scrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
    Object.defineProperty(HTMLElement.prototype, 'hasPointerCapture', { configurable: true, value: () => false })
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: () => undefined })
    const devices = Object.assign(new EventTarget(), {
      enumerateDevices: async () => [
        { kind: 'audioinput', deviceId: 'headset-mic', label: 'Headset microphone' },
        { kind: 'audiooutput', deviceId: 'speakers', label: 'Desk speakers' }
      ]
    })
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: devices })
    try {
      const { user } = await openDockSession()
      await user.click(screen.getByRole('button', { name: 'Call settings' }))
      await user.click(await screen.findByRole('combobox', { name: 'Microphone' }))
      await user.click(await screen.findByRole('option', { name: 'Headset microphone' }))
      expect(runtime.setMicrophone).toHaveBeenCalledWith('headset-mic')

      await user.click(screen.getByRole('combobox', { name: 'Audio output' }))
      await user.click(await screen.findByRole('option', { name: 'Desk speakers' }))
      expect(runtime.setOutput).toHaveBeenCalledWith('speakers')
      await user.click(screen.getByRole('combobox', { name: 'Call language' }))
      await user.click(screen.getByRole('option', { name: 'Automatic detection' }))
      await user.click(screen.getByRole('combobox', { name: 'Voice activity sensitivity' }))
      await user.click(screen.getByRole('option', { name: 'Low' }))
      expect(MockUsePreferenceUtils.getPreferenceValue('feature.voice.realtime.language')).toBe('auto')
      expect(MockUsePreferenceUtils.getPreferenceValue('feature.voice.realtime.vad_eagerness')).toBe('low')
      expect(runtime.start).toHaveBeenCalledOnce()
      expect(realtimeVoiceService.getSnapshot()?.options).toMatchObject({
        microphoneDeviceId: 'headset-mic',
        outputDeviceId: 'speakers'
      })
    } finally {
      if (previous) Object.defineProperty(navigator, 'mediaDevices', previous)
      else Reflect.deleteProperty(navigator, 'mediaDevices')
      if (pointerCapture) Object.defineProperty(HTMLElement.prototype, 'hasPointerCapture', pointerCapture)
      else Reflect.deleteProperty(HTMLElement.prototype, 'hasPointerCapture')
      if (scrollIntoView) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scrollIntoView)
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
    }
  })

  it('shows OS permission primer and Settings recovery for microphone access', async () => {
    media.micStatus.mockResolvedValueOnce('not-determined')
    runtime.start.mockRejectedValueOnce({ reason: 'microphone_permission' })

    const user = userEvent.setup()
    await realtimeVoiceService.openCall({
      topicId,
      modelName: 'GPT Realtime',
      vendorId: 'openai',
      providerName: 'OpenAI',
      options
    })
    render(<DockHost />)
    await waitFor(() => expect(screen.getByText(/Allow microphone access in the system prompt/)).toBeVisible())
    expect(runtime.start).not.toHaveBeenCalled()

    act(() => realtimeVoiceService.selectDevice(realtimeVoiceService.getSnapshot()!.id, 'input', 'primer-mic'))
    await user.click(screen.getByRole('button', { name: 'Continue' }))
    expect(runtime.start).toHaveBeenCalledWith(expect.objectContaining({ microphoneDeviceId: 'primer-mic' }))
    await waitFor(() => expect(realtimeVoiceService.getSnapshot()?.primer).toEqual({ denied: true }))
    await waitFor(() => expect(screen.getByText(/Microphone access is blocked/)).toBeVisible())
    await user.click(screen.getByRole('button', { name: 'Open System Settings' }))
    expect(media.openMicSettings).toHaveBeenCalledOnce()

    media.micStatus.mockResolvedValue('granted')
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(runtime.start).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getByText('Listening. Ask anything.')).toBeVisible())
  })

  it('clears controls when Main closes a minimized call without a local hang-up', async () => {
    const { call } = await openDockSession()
    act(() => realtimeVoiceService.setMinimized(call.id, true))
    update({ phase: 'closed' })
    expect(realtimeVoiceService.getSnapshot()).toBeUndefined()
    expect(screen.queryByRole('button', { name: 'End conversation' })).toBeNull()
    expect(runtime.end).not.toHaveBeenCalled()
  })

  it('retries a failed start without losing the selected call options', async () => {
    runtime.start.mockRejectedValueOnce({ reason: 'microphone_unavailable' })
    const { user } = await openDockSession()
    await user.click(await screen.findByRole('button', { name: 'Retry' }))
    expect(runtime.start).toHaveBeenCalledTimes(2)
    expect(runtime.start).toHaveBeenLastCalledWith(options)
    expect(await screen.findByText('Listening. Ask anything.')).toBeVisible()
  })

  it('surfaces a retryable error toast when hang-up transcript persistence fails cleanly', async () => {
    runtime.end.mockResolvedValueOnce({ persistFailed: true })
    await openDockSession()

    await act(async () => {
      await realtimeVoiceService.endCall(topicId)
    })

    expect(toastMocks.error).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Could not finish the conversation or save its transcript.',
        action: expect.objectContaining({
          label: 'Retry',
          onClick: expect.any(Function)
        })
      })
    )
    expect(realtimeVoiceService.getSnapshot()).toBeUndefined()

    const retryAction = toastMocks.error.mock.calls[0][0].action
    await act(async () => {
      await retryAction.onClick()
    })
    expect(media.endRealtime).toHaveBeenCalledWith({ sessionId: 'rt-session-1' })
    expect(toastMocks.success).toHaveBeenCalledTimes(1)
  })

  it('serializes competing call replacements while tearing down the previous call', async () => {
    const firstEnd = Promise.withResolvers<{ persistFailed?: boolean }>()
    const firstController = {
      subscribe: vi.fn(() => () => {}),
      getSnapshot: () => ({ ...initial, phase: 'listening' as const }),
      getSessionId: () => 'rt-a',
      start: vi.fn(async () => {}),
      end: vi.fn(() => firstEnd.promise)
    } as unknown as InstanceType<typeof hoisted.FakeController>
    const createdControllers: Array<{ start: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> }> = []
    const makeReplacementController = () => {
      const controller = {
        subscribe: vi.fn(() => () => {}),
        getSnapshot: () => ({ ...initial, phase: 'listening' as const }),
        getSessionId: () => `rt-b-${createdControllers.length + 1}`,
        start: vi.fn(async () => {}),
        end: vi.fn(async () => ({}))
      }
      createdControllers.push(controller)
      return controller as unknown as InstanceType<typeof hoisted.FakeController>
    }

    await realtimeVoiceService.openCall(
      {
        topicId: 'agent-session:sess-a',
        modelName: 'GPT Realtime',
        vendorId: 'openai',
        providerName: 'OpenAI',
        options: { topicId: 'agent-session:sess-a', modelId: 'openai::gpt-realtime' }
      },
      () => firstController as never
    )

    const secondInput = {
      topicId: 'agent-session:sess-b',
      modelName: 'GPT Realtime',
      vendorId: 'openai' as const,
      providerName: 'OpenAI',
      options: { topicId: 'agent-session:sess-b', modelId: 'openai::gpt-realtime' as const }
    }
    const attempt1 = realtimeVoiceService.openCall(secondInput, () => makeReplacementController() as never)
    const attempt2 = realtimeVoiceService.openCall(secondInput, () => makeReplacementController() as never)

    expect(firstController.end).toHaveBeenCalledTimes(1)
    expect(createdControllers).toHaveLength(0)

    firstEnd.resolve({})
    await Promise.all([attempt1, attempt2])

    expect(createdControllers).toHaveLength(1)
    expect(createdControllers[0].start).toHaveBeenCalledTimes(1)
    expect(realtimeVoiceService.getSnapshot()?.topicId).toBe('agent-session:sess-b')
  })

  it('clears the call and surfaces a toast when the controller terminates with an error', async () => {
    await openDockSession()

    update({ phase: 'error', error: 'timeout' })

    expect(realtimeVoiceService.getSnapshot()).toBeUndefined()
    expect(toastMocks.error).toHaveBeenCalledTimes(1)
  })

  it('hides the call language selector for Gemini Live models that ignore languageCode', async () => {
    const user = userEvent.setup()
    await realtimeVoiceService.openCall({
      topicId,
      modelName: 'Gemini 2.5 Native Audio',
      vendorId: 'gemini',
      providerName: 'Gemini',
      options: { topicId, modelId: 'gemini::gemini-2.5-flash-native-audio-preview-12-2025' }
    })
    const { unmount } = render(<DockHost />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Call settings' })).toBeVisible())
    await user.click(screen.getByRole('button', { name: 'Call settings' }))
    expect(screen.queryByRole('combobox', { name: 'Call language' })).not.toBeInTheDocument()
    unmount()

    realtimeVoiceService.resetForTest()
    await realtimeVoiceService.openCall({
      topicId,
      modelName: 'Gemini 3.8 Live',
      vendorId: 'gemini',
      providerName: 'Gemini',
      options: { topicId, modelId: 'gemini::gemini-3.8-live' }
    })
    render(<DockHost />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Call settings' })).toBeVisible())
    await user.click(screen.getByRole('button', { name: 'Call settings' }))
    expect(screen.getByRole('combobox', { name: 'Call language' })).toBeVisible()
  })

  it('notifies registered session-return handlers (such as multi-select exit) when returning from the pill', async () => {
    const onReturn = vi.fn()
    const unregister = realtimeVoiceService.registerSessionReturn(topicId, onReturn)
    try {
      const user = userEvent.setup()
      await realtimeVoiceService.openCall({
        topicId,
        agentName: 'Cherry Assistant',
        modelName: 'GPT Realtime',
        vendorId: 'openai',
        providerName: 'OpenAI',
        options
      })
      render(<DockHost showSession={false} />)
      const returnButtons = await screen.findAllByRole('button', { name: 'Return to voice session' })
      await user.click(returnButtons[0])
      expect(onReturn).toHaveBeenCalledTimes(1)
    } finally {
      unregister()
    }
  })

  it('restores keyboard focus to the Open button on Escape and localizes transcript durations', async () => {
    expect(formatCompactDuration(122_000, 'en-US')).toBe('2m 02s')
    expect(formatCompactDuration(122_000, 'zh-CN')).toContain('分钟')
    expect(formatCompactDuration(122_000, 'zh-CN')).not.toMatch(/[hms]/)

    const user = userEvent.setup()
    const startedAt = new Date(2026, 11, 15, 17, 31).getTime()
    render(
      <VoiceSessionMarker
        data={{
          status: 'stopped',
          startedAt,
          endedAt: startedAt + 122_000,
          durationMs: 122_000,
          summary: 'Checked build status.',
          turns: [{ role: 'user', text: 'Check the build.' }]
        }}
      />
    )

    const openButton = screen.getByRole('button', { name: 'Open' })
    openButton.focus()
    await user.keyboard('{Enter}')
    expect(await screen.findByRole('dialog')).toBeVisible()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(openButton).toHaveFocus()
  })

  it('hides the call duration timer until the realtime connection is established', async () => {
    const pendingStart = Promise.withResolvers<void>()
    runtime.start.mockImplementationOnce(() => {
      update({ phase: 'connecting' })
      return pendingStart.promise
    })

    const opening = realtimeVoiceService.openCall({
      topicId,
      agentName: 'Cherry Assistant',
      modelName: 'GPT Realtime',
      vendorId: 'openai',
      providerName: 'OpenAI',
      options
    })
    render(<DockHost />)
    await waitFor(() => expect(screen.getByText('Connecting voice session…')).toBeVisible())
    expect(screen.queryByRole('timer')).not.toBeInTheDocument()

    await act(async () => {
      hoisted.setState({ ...hoisted.getState(), phase: 'listening' })
      for (const listener of hoisted.listeners) listener()
      pendingStart.resolve()
      await opening
    })
    await waitFor(() => expect(screen.getByRole('timer')).toHaveTextContent('00:00'))
  })

  it('allows dragging the minimized floating pill without accidentally firing button clicks', async () => {
    const { user } = await openDockSession()
    await user.click(screen.getByRole('button', { name: 'Minimize voice panel' }))

    const pill = screen.getByRole('region', { name: 'Realtime conversation' })
    const endButton = within(pill).getByRole('button', { name: 'End conversation' })
    vi.spyOn(pill, 'getBoundingClientRect').mockReturnValue({
      x: 800,
      y: 700,
      width: 180,
      height: 48,
      top: 700,
      left: 800,
      right: 980,
      bottom: 748,
      toJSON: () => ({})
    })
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1200 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 })

    act(() => {
      endButton.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 950, clientY: 720 }))
      window.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 830, clientY: 600 }))
      window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: 830, clientY: 600 }))
    })
    fireEvent.click(endButton)

    // Drag moved the pill up and left without triggering End.
    expect(pill.style.right).toBe('140px')
    expect(pill.style.bottom).toBe('140px')
    expect(runtime.end).not.toHaveBeenCalled()
    expect(realtimeVoiceService.getSnapshot()).toBeDefined()
  })
})

describe('voiceTranscriptReveal', () => {
  it('keeps showing the spoken assistant turn while speaking and paces CJK vs Latin smoothly', () => {
    const caption = resolveActiveVoiceCaption({
      phase: 'speaking',
      assistantTranscript: '',
      userTranscript: '',
      turns: [
        { id: 'a1', role: 'assistant', text: 'Voxlet 是一个 2.5D 体素引擎。', timestamp: 1 },
        { id: 'u2', role: 'user', text: '嗯。', timestamp: 2 }
      ]
    })
    expect(caption).toEqual({
      role: 'assistant',
      text: 'Voxlet 是一个 2.5D 体素引擎。',
      speaking: true
    })

    expect(
      isSameUtteranceContinuation(
        { role: 'assistant', text: 'Voxlet 是一个' },
        { role: 'assistant', text: 'Voxlet 是一个 2.5D 体素引擎。' }
      )
    ).toBe(true)
    expect(
      isSameUtteranceContinuation(
        { role: 'assistant', text: 'Voxlet 是一个' },
        { role: 'assistant', text: '总的来说，这个项目用于渲染体素。' }
      )
    ).toBe(false)

    const cjkChars = Array.from('这是一个测试句子用来验证中文流畅显示节奏')
    const afterStep = advanceTranscriptReveal(0, cjkChars, 0.05)
    expect(afterStep).toBeGreaterThan(0.2)
    expect(afterStep).toBeLessThan(1)
    expect(advanceTranscriptReveal(cjkChars.length, cjkChars, 0.05)).toBe(cjkChars.length)
  })
})
