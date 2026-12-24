import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { CommandContextKeyProvider, CommandProvider } from '@renderer/components/command'
import { TabsContext, type TabsContextValue } from '@renderer/hooks/tab'
import { useActiveRealtimeVoice } from '@renderer/hooks/useRealtimeVoice'
import { type RealtimeVoiceSnapshot, realtimeVoiceService, VoiceDomainError } from '@renderer/services/voice'
import type * as VoiceServiceModule from '@renderer/services/voice/VoiceService'

import { RealtimeVoiceDock } from '../RealtimeVoiceDock'
import { RealtimeVoiceFloatingPill, resetFloatingPillOffsetForTest } from '../RealtimeVoiceFloatingPill'
import { advanceVoiceEnvelope, gateVoiceEnergy, voiceVisualMode } from '../voiceAudioEnvelope'
import { VoiceSessionMarker } from '../VoiceSessionMarker'

vi.unmock('@cherrystudio/ui')

const initial: RealtimeVoiceSnapshot = {
  phase: 'idle',
  muted: false,
  outputMuted: false,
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
  interrupt: vi.fn(async () => {})
}))
const hoisted = vi.hoisted(() => {
  const listeners = new Set<() => void>()
  let state: RealtimeVoiceSnapshot = {
    phase: 'idle',
    muted: false,
    outputMuted: false,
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
    interrupt = runtime.interrupt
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
  resetFloatingPillOffsetForTest()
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
    modelName: 'GPT Realtime',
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
    const attack = advanceVoiceEnvelope(0, 0.05, 1)
    const release = advanceVoiceEnvelope(attack, 0.05, 0)
    expect(attack).toBeGreaterThan(0.5)
    expect(release).toBeLessThan(attack)
    expect(attack - 0).toBeGreaterThan(attack - release)

    expect(gateVoiceEnergy(0.02)).toBe(0)
    expect(gateVoiceEnergy(0.5)).toBeGreaterThan(0.4)
  })

  it('distinguishes connecting/reconnecting loader mode from thinking mode', () => {
    expect(voiceVisualMode('connecting', false)).toBe('connecting')
    expect(voiceVisualMode('reconnecting', false)).toBe('connecting')
    expect(voiceVisualMode('thinking', false)).toBe('thinking')
    expect(voiceVisualMode('listening', false)).toBe('listening')
    expect(voiceVisualMode('listening', true)).toBe('muted')
  })
})

function stubMinimalWebGlContext() {
  const gl = {
    VERTEX_SHADER: 35633,
    FRAGMENT_SHADER: 35632,
    COMPILE_STATUS: 35713,
    LINK_STATUS: 35714,
    ARRAY_BUFFER: 34962,
    STATIC_DRAW: 35044,
    FLOAT: 5126,
    TRIANGLE_STRIP: 5,
    DEPTH_TEST: 2929,
    createShader: vi.fn(() => ({})),
    shaderSource: vi.fn(),
    compileShader: vi.fn(),
    getShaderParameter: vi.fn(() => true),
    deleteShader: vi.fn(),
    createProgram: vi.fn(() => ({})),
    attachShader: vi.fn(),
    linkProgram: vi.fn(),
    getProgramParameter: vi.fn(() => true),
    deleteProgram: vi.fn(),
    createBuffer: vi.fn(() => ({})),
    bindBuffer: vi.fn(),
    bufferData: vi.fn(),
    deleteBuffer: vi.fn(),
    getAttribLocation: vi.fn(() => 0),
    getUniformLocation: vi.fn(() => ({})),
    viewport: vi.fn(),
    useProgram: vi.fn(),
    enableVertexAttribArray: vi.fn(),
    vertexAttribPointer: vi.fn(),
    disable: vi.fn(),
    isContextLost: vi.fn(() => false),
    uniform1f: vi.fn(),
    uniform2f: vi.fn(),
    drawArrays: vi.fn()
  }
  return vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(gl as never)
}

describe('RealtimeVoiceDock and RealtimeVoiceFloatingPill', () => {
  it('renders only the Codex-style floating voice orb, interrupts on click, and keeps the orb mounted if interrupt fails', async () => {
    const { user } = await openDockSession()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Realtime conversation' })).toBeVisible()
    expect(screen.queryByRole('timer')).not.toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Listening')

    // Clicking the orb interrupts while speaking.
    update({ phase: 'speaking' })
    const interruptOrb = screen.getByRole('button', { name: 'Interrupt response' })
    expect(interruptOrb).toBeEnabled()
    await user.click(interruptOrb)
    expect(runtime.interrupt).toHaveBeenCalledTimes(1)

    // A rejected interrupt surfaces a toast instead of locking out the orb.
    runtime.interrupt.mockRejectedValueOnce(new Error('interrupt failed'))
    await user.click(interruptOrb)
    await waitFor(() => expect(toastMocks.error).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('button', { name: 'Interrupt response' })).toBeVisible()
  })

  it('skips RAF audio polling when WebGL is unavailable and samples only the active speaker when WebGL is active', async () => {
    const getInputLevel = vi.fn(() => 0.6)
    const getOutputLevel = vi.fn(() => 0.7)
    const fallback = await openDockSession()
    update({ getInputLevel, getOutputLevel })
    expect(getInputLevel).not.toHaveBeenCalled()
    expect(getOutputLevel).not.toHaveBeenCalled()
    fallback.unmount()

    const glSpy = stubMinimalWebGlContext()
    try {
      realtimeVoiceService.resetForTest()
      runtime.start.mockClear()
      await openDockSession()
      update({ getInputLevel, getOutputLevel })
      await waitFor(() => expect(getInputLevel).toHaveBeenCalled())
      expect(getOutputLevel).not.toHaveBeenCalled()
      getInputLevel.mockClear()
      update({ phase: 'speaking', muted: true })
      await waitFor(() => expect(getOutputLevel).toHaveBeenCalled())
      expect(getInputLevel).not.toHaveBeenCalled()
    } finally {
      glSpy.mockRestore()
    }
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

  it('maps timeout start errors to the timeout status copy instead of generic failure', async () => {
    runtime.start.mockRejectedValueOnce(new VoiceDomainError('timeout'))
    await realtimeVoiceService.openCall({
      topicId,
      modelName: 'GPT Realtime',
      options
    })
    render(<DockHost />)
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(i18n.t('settings.voice.status.timeout'))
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

    await waitFor(() => {
      fireEvent.click(returnButton)
      expect(openTab).toHaveBeenCalledWith('/app/agents?sessionId=sess-1')
    })

    // When an in-place handler (e.g. exiting multi-select on the active tab) consumes return, do not open a new tab.
    openTab.mockClear()
    const inPlace = vi.fn(() => true)
    const unregister = realtimeVoiceService.registerSessionReturn(topicId, inPlace)
    try {
      await user.click(returnButton)
      expect(inPlace).toHaveBeenCalledTimes(1)
      expect(openTab).not.toHaveBeenCalled()
    } finally {
      unregister()
    }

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
  it('formats stopped voice session durations across seconds, minutes, and hours', () => {
    const startedAt = new Date(2026, 11, 15, 17, 31).getTime()
    const { rerender } = render(
      <VoiceSessionMarker data={{ status: 'stopped', startedAt, endedAt: startedAt + 72_000, durationMs: 72_000 }} />
    )
    expect(screen.getByRole('separator')).toHaveTextContent('Stopped voice chat · 1m 12s')
    expect(screen.queryByRole('button')).not.toBeInTheDocument()

    rerender(
      <VoiceSessionMarker data={{ status: 'stopped', startedAt, endedAt: startedAt + 45_000, durationMs: 45_000 }} />
    )
    expect(screen.getByRole('separator')).toHaveTextContent('Stopped voice chat · 45s')

    rerender(
      <VoiceSessionMarker
        data={{ status: 'stopped', startedAt, endedAt: startedAt + 3_720_000, durationMs: 3_720_000 }}
      />
    )
    expect(screen.getByRole('separator')).toHaveTextContent('Stopped voice chat · 1h 02m')
  })
})
