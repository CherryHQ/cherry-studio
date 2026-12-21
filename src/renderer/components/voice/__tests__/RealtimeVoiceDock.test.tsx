import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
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
import { advanceVoiceEnvelope, gateVoiceEnergy, sampleAnalyserLevel } from '../voiceAudioEnvelope'
import { formatCompactDuration, VoiceSessionMarker } from '../VoiceTranscriptCard'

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
        {active && <RealtimeVoiceDock call={active} />}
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
  it('responds to input levels with a quicker attack than release and gates ambient silence', () => {
    const idle = { level: 0, peak: 0, time: 0 }
    const attack = advanceVoiceEnvelope(idle, 0.05, 1)
    const release = advanceVoiceEnvelope(attack, 0.05, 0)
    expect(attack.level).toBeGreaterThan(0.5)
    expect(release.level).toBeGreaterThan(0.4)
    expect(release.peak).toBeGreaterThanOrEqual(release.level)

    expect(gateVoiceEnergy(0.02)).toBe(0)
    expect(gateVoiceEnergy(0.5)).toBeGreaterThan(0.4)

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
  it('renders only the Codex-style floating voice orb without settings, devices, or transcript boxes', async () => {
    const { user } = await openDockSession()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Realtime conversation' })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Call settings' })).not.toBeInTheDocument()
    expect(screen.queryByRole('timer')).not.toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Listening')

    // Clicking the orb interrupts while speaking.
    update({ phase: 'speaking' })
    const interruptOrb = screen.getByRole('button', { name: 'Interrupt response' })
    expect(interruptOrb).toBeEnabled()
    await user.click(interruptOrb)
    expect(runtime.interrupt).toHaveBeenCalledTimes(1)
  })

  it('uses only the current speaker’s audio analyser, even while the microphone is muted', async () => {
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

  it('reads WebRTC audio levels for the active speaker when AnalyserNode is unavailable', async () => {
    await openDockSession()
    const getInputLevel = vi.fn(() => 0.6)
    const getOutputLevel = vi.fn(() => 0.7)
    update({ inputAnalyser: undefined, outputAnalyser: undefined, getInputLevel, getOutputLevel })
    await waitFor(() => expect(getInputLevel).toHaveBeenCalled())
    expect(getOutputLevel).not.toHaveBeenCalled()
    getInputLevel.mockClear()
    update({ phase: 'speaking', muted: true })
    await waitFor(() => expect(getOutputLevel).toHaveBeenCalled())
    expect(getInputLevel).not.toHaveBeenCalled()
  })

  it('supports Alt+M mute shortcut while connecting, reconnecting, and listening, and never hangs up on Escape', async () => {
    await openDockSession()
    const shortcut = { altKey: true, code: 'KeyM', key: 'µ' }
    update({ phase: 'connecting' })
    fireEvent.keyDown(document.body, shortcut)
    expect(runtime.setMuted).toHaveBeenCalledWith(true)

    runtime.setMuted.mockClear()
    update({ phase: 'reconnecting', muted: true })
    fireEvent.keyDown(document.body, shortcut)
    expect(runtime.setMuted).toHaveBeenCalledWith(false)

    runtime.setMuted.mockClear()
    update({ phase: 'listening', muted: false })
    fireEvent.keyDown(document.body, { ...shortcut, repeat: true })
    expect(runtime.setMuted).not.toHaveBeenCalled()
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(runtime.end).not.toHaveBeenCalled()
  })

  it('shows inline microphone permission primer and retryable start errors above the composer', async () => {
    const user = userEvent.setup()
    media.micStatus.mockReset()
    media.micStatus
      .mockResolvedValueOnce('not-determined')
      .mockResolvedValueOnce('denied')
      .mockResolvedValueOnce('granted')
    await realtimeVoiceService.openCall({
      topicId,
      modelName: 'GPT Realtime',
      vendorId: 'openai',
      providerName: 'OpenAI',
      options
    })
    render(<DockHost />)
    await waitFor(() => expect(screen.getByText(/microphone access/i)).toBeVisible())
    await user.click(screen.getByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open System Settings' })).toBeVisible())
    await user.click(screen.getByRole('button', { name: 'Open System Settings' }))
    expect(media.openMicSettings).toHaveBeenCalledTimes(1)
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(runtime.start).toHaveBeenCalledTimes(1))
  })

  it('shows a minimal draggable floating pill only when viewing a different session, and returns or hangs up cleanly', async () => {
    const openTab = vi.fn()
    const tabsValue = { openTab } as unknown as TabsContextValue
    const { user, rerender } = await openDockSession()
    expect(screen.queryByRole('button', { name: 'Return to voice session' })).not.toBeInTheDocument()

    rerender(
      <TabsContext value={tabsValue}>
        <DockHost showSession={false} />
      </TabsContext>
    )
    const returnButton = await screen.findByRole('button', { name: 'Return to voice session' })
    await waitFor(() => expect(returnButton).toBeVisible())

    // Dragging suppresses accidental click navigation.
    const pill = screen.getByRole('region', { name: 'Realtime conversation' })
    fireEvent(
      pill,
      Object.assign(new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 200, clientY: 200 }), {
        pointerId: 1
      })
    )
    fireEvent(
      window,
      Object.assign(new MouseEvent('pointermove', { bubbles: true, clientX: 160, clientY: 160 }), { pointerId: 1 })
    )
    fireEvent(
      window,
      Object.assign(new MouseEvent('pointerup', { bubbles: true, clientX: 160, clientY: 160 }), { pointerId: 1 })
    )
    fireEvent.click(returnButton)
    expect(openTab).not.toHaveBeenCalled()

    await new Promise((resolve) => setTimeout(resolve, 10))
    await user.click(returnButton)
    expect(openTab).toHaveBeenCalledWith('/app/agents?sessionId=sess-1')

    await user.click(screen.getByRole('button', { name: 'End conversation' }))
    await waitFor(() => expect(runtime.end).toHaveBeenCalledTimes(1))
    expect(realtimeVoiceService.getSnapshot()).toBeUndefined()
  })

  it('maintains a single global call across sessions and offers a retry toast when archive persistence fails', async () => {
    runtime.end.mockResolvedValueOnce({ persistFailed: true })
    await openDockSession('agent-session:sess-1')
    await realtimeVoiceService.openCall({
      topicId: 'agent-session:sess-2',
      modelName: 'GPT Realtime',
      vendorId: 'openai',
      providerName: 'OpenAI',
      options: { ...options, topicId: 'agent-session:sess-2' }
    })
    await waitFor(() => expect(toastMocks.error).toHaveBeenCalled())
    const action = toastMocks.error.mock.calls[0][0].action
    await act(async () => {
      action.onClick()
    })
    expect(media.endRealtime).toHaveBeenCalledWith({ sessionId: 'rt-session-1' })
  })
})

describe('VoiceSessionMarker', () => {
  it('renders a lightweight divider for stopped sessions without embedded turns and preserves legacy transcript dialogs', async () => {
    const user = userEvent.setup()
    const { rerender } = render(
      <VoiceSessionMarker
        data={{ status: 'stopped', startedAt: 1_700_000_000_000, endedAt: 1_700_000_072_000, durationMs: 72_000 }}
      />
    )
    expect(screen.getByRole('separator')).toHaveTextContent(formatCompactDuration(72_000, 'en-US'))
    expect(screen.queryByRole('button', { name: 'Open' })).not.toBeInTheDocument()

    // Legacy archived calls with embedded turns still remain viewable.
    rerender(
      <VoiceSessionMarker
        data={{
          status: 'stopped',
          startedAt: 1_700_000_000_000,
          endedAt: 1_700_000_072_000,
          durationMs: 72_000,
          summary: 'Checked tests',
          turns: [
            { role: 'user', text: 'Check tests' },
            { role: 'assistant', text: 'All green' }
          ]
        }}
      />
    )
    await user.click(screen.getByRole('button', { name: 'Open' }))
    expect(await screen.findByText('Check tests')).toBeVisible()
  })
})
