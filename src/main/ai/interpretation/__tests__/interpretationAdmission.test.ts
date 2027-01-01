import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { session } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import type * as LocalAdapters from '@main/ai/voice/localAdapters'
import { VoiceSessionService, type VoiceOwner } from '@main/ai/voice/VoiceSessionService'
import { BaseService } from '@main/core/lifecycle'
import { WindowType } from '@main/core/window/types'
import { APPLE_ASR_MODEL_ID, APPLE_TTS_MODEL_ID } from '@shared/ai/localVoice'

import { InterpretationSessionService } from '../InterpretationSessionService'
import { EN_ZH, installRuntime, ManualEngine } from './interpretationHarness'

const native = vi.hoisted(() => ({ speech: vi.fn(), install: vi.fn() }))

vi.mock('@main/ai/voice/localAdapters', async (importOriginal) => {
  const { speechFixture } = await import('@main/ai/voice/__tests__/voiceExecutionFixtures')
  return {
    ...(await importOriginal<typeof LocalAdapters>()),
    getSpeechOperations: (id: string) => [speechFixture(id, native.speech)],
    installVoiceLocale: native.install,
    voiceAudioProcess: { id: 'voice.audio' }
  }
})

describe('interpretation, dictation and read-aloud exclude each other', () => {
  let voice: VoiceSessionService
  let interpretation: InterpretationSessionService
  let engine: ManualEngine
  let owner: VoiceOwner
  let scratch: string
  const send = vi.fn()

  beforeEach(async () => {
    vi.stubGlobal(
      'process',
      Object.defineProperties(Object.create(process), {
        platform: { value: 'darwin' },
        arch: { value: 'arm64' },
        getSystemVersion: { value: () => '26.3' }
      })
    )
    BaseService.resetInstances()
    send.mockReset()
    Object.assign(session.defaultSession, {
      setPermissionCheckHandler: vi.fn(),
      setPermissionRequestHandler: vi.fn(),
      setDisplayMediaRequestHandler: vi.fn()
    })
    // Synthesis runs until it is aborted, so read-aloud is always in progress.
    native.speech
      .mockReset()
      .mockImplementation(
        (_model, _text, _options, signal: AbortSignal) =>
          new Promise((_resolve, reject) =>
            signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          )
      )
    native.install.mockReset()
    const webContents = Object.assign(new EventEmitter(), {
      id: 1,
      isDestroyed: () => false
    }) as unknown as VoiceOwner['webContents']
    owner = { windowId: randomUUID(), webContents }
    installRuntime({
      VoiceSessionService: () => voice,
      UtilityProcessManager: () => ({ register: vi.fn() }),
      IpcApiService: () => ({ broadcast: vi.fn(), broadcastToType: vi.fn(), send }),
      WindowManager: () => ({
        getWindow: () => ({ webContents, isDestroyed: () => false }),
        getWindowType: () => WindowType.Main
      })
    })
    scratch = mkdtempSync(path.join(tmpdir(), 'interpretation-admission-'))
    vi.mocked(application.getPath).mockReturnValue(scratch)
    voice = new VoiceSessionService()
    await voice._doInit()
    interpretation = new InterpretationSessionService()
    await interpretation._doInit()
    engine = new ManualEngine('engine')
    interpretation.registerEngine(engine)
  })

  afterEach(async () => {
    await interpretation._doStop()
    await voice._doStop()
    rmSync(scratch, { recursive: true, force: true })
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  const dictate = () =>
    voice.startRecording(owner, { sessionId: randomUUID(), requestId: randomUUID(), source: 'dictation' })
  const readAloud = () =>
    voice.speech(owner, {
      sessionId: randomUUID(),
      requestId: randomUUID(),
      modelId: APPLE_TTS_MODEL_ID,
      text: 'Text',
      voice: 'exact',
      source: 'playback',
      trigger: 'manual'
    })
  const installLanguage = () =>
    voice.installAsset(owner, {
      sessionId: randomUUID(),
      requestId: randomUUID(),
      modelId: APPLE_ASR_MODEL_ID,
      language: 'en-US'
    })

  async function interpret() {
    const state = await interpretation.start({ engineId: 'engine', directions: [EN_ZH] })
    if (state.phase === 'idle') throw new Error('Expected an active session')
    await vi.waitFor(() => expect(interpretation.getSnapshot().state.phase).toBe('running'))
    return state.sessionId
  }

  async function expectVoiceRefused() {
    await expect(dictate()).rejects.toMatchObject({ reason: 'busy' })
    await expect(readAloud()).rejects.toMatchObject({ reason: 'busy' })
    await expect(installLanguage()).rejects.toMatchObject({ reason: 'busy' })
  }

  it('stops read-aloud before it starts', async () => {
    const reading = readAloud()
    const aborted = expect(reading).rejects.toMatchObject({ reason: 'aborted' })
    await vi.waitFor(() => expect(voice.getState(owner).phase).toBe('generating'))
    await interpret()

    expect(voice.getState(owner).phase).toBe('idle')
    await aborted
    expect(send).toHaveBeenCalledWith(
      owner.windowId,
      'ai.voice.session_event',
      expect.objectContaining({ type: 'command', command: 'stop' })
    )
  })

  it('is refused while someone dictates, and leaves the dictation running', async () => {
    const dictation = await dictate()
    await expect(interpret()).rejects.toMatchObject({ reason: 'busy' })
    expect(voice.getState(owner)).toEqual(dictation)
    expect(interpretation.getSnapshot().state.phase).toBe('idle')
    expect(engine.requests).toHaveLength(0)
  })

  it('is refused while a dictation is still waiting for read-aloud to stop', async () => {
    void readAloud().catch(() => undefined)
    await vi.waitFor(() => expect(voice.getState(owner).phase).toBe('generating'))
    const dictation = dictate()
    await expect(interpret()).rejects.toMatchObject({ reason: 'busy' })
    await expect(dictation).resolves.toMatchObject({ phase: 'recording' })
  })

  it('refuses voice sessions while running or paused, and allows them after a stop', async () => {
    const id = await interpret()
    await expectVoiceRefused()
    interpretation.pause(id)
    await expectVoiceRefused()
    await interpretation.stop(id)
    await expect(dictate()).resolves.toMatchObject({ phase: 'recording' })
  })

  it.each([
    ['the engine fails', async () => engine.emit({ type: 'failed', reason: 'engine_failed' })],
    ['the interpretation service stops', () => interpretation._doStop()]
  ])('allows voice sessions again after %s', async (_case, finish) => {
    await interpret()
    await finish()
    await expect(dictate()).resolves.toMatchObject({ phase: 'recording' })
  })

  it('grants microphone access only to the named window while audio is reserved', async () => {
    const callbacks = {
      request: undefined as
        | ((
            wc: unknown,
            permission: string,
            cb: (allowed: boolean) => void,
            details: { isMainFrame: boolean; requestingUrl: string; mediaTypes: string[] }
          ) => void)
        | undefined
    }
    vi.mocked(session.defaultSession.setPermissionRequestHandler).mockImplementation((handler) => {
      callbacks.request = handler as typeof callbacks.request
    })
    await voice._doStop()
    await voice._doInit()
    const captionWebContents = Object.assign(new EventEmitter(), {
      id: 2,
      isDestroyed: () => false
    }) as unknown as VoiceOwner['webContents']
    const captionId = randomUUID()
    installRuntime({
      VoiceSessionService: () => voice,
      UtilityProcessManager: () => ({ register: vi.fn() }),
      IpcApiService: () => ({ broadcast: vi.fn(), broadcastToType: vi.fn(), send }),
      WindowManager: () => ({
        getWindow: (id: string) =>
          id === captionId
            ? { webContents: captionWebContents, isDestroyed: () => false }
            : { webContents: owner.webContents, isDestroyed: () => false },
        getWindowType: (id: string) => (id === captionId ? WindowType.InterpretationCaption : WindowType.Main),
        getWindowIdByWebContents: (wc: unknown) => (wc === captionWebContents ? captionId : owner.windowId)
      })
    })
    const trustedUrl = new URL(`file://${path.join(scratch, 'renderer', 'index.html')}`).href
    const ask = (wc: unknown) => {
      let allowed = false
      callbacks.request?.(wc, 'media', (value) => (allowed = value), {
        isMainFrame: true,
        requestingUrl: trustedUrl,
        mediaTypes: ['audio']
      })
      return allowed
    }

    expect(() => voice.grantReservedMicrophone(captionWebContents as never)).toThrow('invalid_request')
    const reservation = await voice.reserveAudio()
    expect(ask(captionWebContents)).toBe(false)
    expect(ask(owner.webContents)).toBe(false)

    const grant = voice.grantReservedMicrophone(captionWebContents as never)
    expect(ask(captionWebContents)).toBe(true)
    expect(ask(owner.webContents)).toBe(false)

    grant.dispose()
    expect(ask(captionWebContents)).toBe(false)

    voice.grantReservedMicrophone(captionWebContents as never)
    expect(ask(captionWebContents)).toBe(true)
    reservation.dispose()
    expect(ask(captionWebContents)).toBe(false)

    // A new reservation must not inherit a microphone grant leaked from the previous one.
    const nextReservation = await voice.reserveAudio()
    expect(ask(captionWebContents)).toBe(false)
    nextReservation.dispose()
  })
})
