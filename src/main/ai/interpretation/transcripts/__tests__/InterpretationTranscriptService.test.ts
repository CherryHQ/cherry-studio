import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import type * as FsPromises from 'node:fs/promises'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { BaseService } from '@main/core/lifecycle'
import { atomicWriteFile } from '@main/utils/file'
import type * as FileUtils from '@main/utils/file'
import type { InterpretationTranscriptKeeping } from '@shared/data/preference/preferenceTypes'

import {
  EN_ZH,
  installRuntime,
  ManualEngine,
  segment,
  switchPlugin,
  ZH_EN
} from '../../__tests__/interpretationHarness'
import { InterpretationSessionService } from '../../InterpretationSessionService'
import { InterpretationTranscriptService } from '../InterpretationTranscriptService'

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof FsPromises>()
  return { ...original, rm: vi.fn(original.rm) }
})
vi.mock('@main/utils/file', async (importOriginal) => {
  const original = await importOriginal<typeof FileUtils>()
  return { ...original, atomicWriteFile: vi.fn(original.atomicWriteFile) }
})

const MINUTE = 60_000
const UNKNOWN = '00000000-0000-4000-8000-000000000000'
const GAP = { fromMs: 2_000, toMs: 3_000, reason: 'connection-lost' } as const
const HELLO = segment('a', 2, ['Hello there.'], {
  final: true,
  startMs: 100,
  endMs: 900,
  speaker: { id: 's1', name: 'Lin', match: 'unsure' },
  translation: ['你好。']
})
const BYE = segment('b', 5, ['Goodbye.'], { final: true, startMs: 3_100, endMs: 3_900, translation: ['再见。'] })

describe('InterpretationTranscriptService', () => {
  let root: string
  let sessions: InterpretationSessionService
  let transcripts: InterpretationTranscriptService
  let engine: ManualEngine
  let gone: string[][]
  const broadcast = vi.fn()

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    root = path.join(mkdtempSync(path.join(tmpdir(), 'interpretation-transcripts-')), 'transcripts')
    vi.mocked(application.getPath).mockImplementation((_key, name) => (name ? path.join(root, name) : root))
    installRuntime({
      VoiceSessionService: () => ({ reserveAudio: async () => ({ dispose: () => {} }) }),
      InterpretationSessionService: () => sessions,
      IpcApiService: () => ({ send: vi.fn(), broadcastToType: vi.fn(), broadcast })
    })
    agree('ask')
    MockMainCacheServiceUtils.resetMocks()
    broadcast.mockClear()
    await launch()
  })

  afterEach(async () => {
    await quit()
    vi.useRealTimers()
    vi.mocked(atomicWriteFile).mockClear()
    vi.mocked(rm).mockClear()
    rmSync(path.dirname(root), { recursive: true, force: true })
  })

  /** Begins with empty memory, as after starting the application. */
  async function launch() {
    BaseService.resetInstances()
    sessions = new InterpretationSessionService()
    transcripts = new InterpretationTranscriptService()
    await sessions._doInit()
    await transcripts._doInit()
    engine = new ManualEngine('engine')
    sessions.registerEngine(engine)
    gone = []
    transcripts.onDeleted((ids) => gone.push([...ids]))
  }

  /** In the order in which the application stops them. */
  async function quit() {
    await transcripts._doStop()
    await sessions._doStop()
  }

  const agree = (keep: InterpretationTranscriptKeeping) =>
    MockMainPreferenceServiceUtils.simulateExternalPreferenceChange('feature.interpretation.transcript.keep', keep)
  /** Reading waits for everything that was asked for before. */
  const settle = () => transcripts.list()
  const passMinute = async () => {
    vi.advanceTimersByTime(MINUTE)
    await settle()
  }
  const say = (...segments: (typeof HELLO)[]) => {
    for (const segment of segments) engine.emit({ type: 'segment', segment })
  }
  const listed = async () => (await transcripts.list()).map(({ sessionId }) => sessionId)
  const onDisk = () => (existsSync(root) ? readdirSync(root) : [])
  const result = () => MockMainCacheServiceUtils.getSharedCacheValue('interpretation.transcript.result')

  async function begin() {
    const state = await sessions.start({ engineId: 'engine', directions: [EN_ZH] })
    if (state.phase === 'idle') throw new Error('Expected an active session')
    await vi.waitFor(() => expect(sessions.getSnapshot().state.phase).toBe('running'))
    return state.sessionId
  }
  /** One whole session in which something was said. */
  async function meet(...segments: (typeof HELLO)[]) {
    const id = await begin()
    say(...(segments.length ? segments : [HELLO]))
    await sessions.stop(id)
    await settle()
    return id
  }

  describe('consent', () => {
    it.each(['ask', 'off'] as const)(
      'stores nothing while the answer is "%s", also not when quitting',
      async (keep) => {
        agree(keep)
        await meet()
        await begin()
        say(HELLO)
        await passMinute()
        await quit()
        expect(existsSync(root)).toBe(false)
      }
    )

    it('stores the session that has just ended once someone agrees, and every later one', async () => {
      const first = await meet()
      agree('on')
      expect(await listed()).toEqual([first])
      expect(result()).toEqual({ sessionId: first })

      const second = await meet()
      expect((await listed()).toSorted()).toEqual([first, second].toSorted())
    })

    it('removes only the transcript of the running session when the consent is withdrawn', async () => {
      agree('on')
      const before = await meet()
      agree('off')
      await settle()
      expect(onDisk()).toEqual([before])

      agree('on')
      const running = await begin()
      say(HELLO)
      await passMinute()
      expect(onDisk().toSorted()).toEqual([before, running].toSorted())

      agree('off')
      say(BYE)
      await passMinute()
      await sessions.stop(running)
      await settle()
      expect(onDisk()).toEqual([before])
      expect(sessions.getSnapshot().segments).toHaveLength(2)
      expect(gone).toEqual([])
    })

    it('stores everything again when someone agrees before the session ends', async () => {
      agree('on')
      const id = await begin()
      say(HELLO)
      await passMinute()
      agree('off')
      agree('on')
      await sessions.stop(id)
      await expect(transcripts.read(id)).resolves.toMatchObject({ segments: [HELLO] })
    })

    describe('when what was stored cannot be removed', () => {
      const LOCKED = Object.assign(new Error('locked'), { code: 'EPERM' })
      async function withdrawInVain() {
        agree('on')
        const id = await begin()
        say(HELLO)
        await passMinute()
        vi.mocked(rm).mockRejectedValueOnce(LOCKED)
        agree('off')
        await settle()
        expect(onDisk()).toEqual([id])
        // The windows still say that it is kept, which is true.
        expect(result()).toEqual({ sessionId: id })
        return id
      }

      it('tries again within a minute', async () => {
        await withdrawInVain()
        await passMinute()
        expect(onDisk()).toEqual([])
        expect(result()).toBeNull()
      })

      it('tries again when the application quits', async () => {
        await withdrawInVain()
        await quit()
        expect(onDisk()).toEqual([])
      })

      it('removes it from the list and announces it once when the next session has begun', async () => {
        const id = await withdrawInVain()
        await sessions.stop(id)
        expect(await listed()).toEqual([id])
        await begin()
        await settle()
        expect(gone).toEqual([])

        broadcast.mockClear()
        await passMinute()
        expect(onDisk()).toEqual([])
        expect(gone).toEqual([[id]])
        expect(broadcast).toHaveBeenCalledWith('ai.interpretation.transcript.changed', undefined)
        await passMinute()
        expect(gone).toEqual([[id]])
      })

      it('keeps it when someone agrees again', async () => {
        const id = await withdrawInVain()
        agree('on')
        await passMinute()
        expect(onDisk()).toEqual([id])
        await sessions.stop(id)
        await expect(transcripts.read(id)).resolves.toMatchObject({ segments: [HELLO] })
      })
    })

    it('announces a withdrawn session once, however long the disk takes', async () => {
      const disk = Promise.withResolvers<void>()
      agree('on')
      const id = await begin()
      say(HELLO)
      await passMinute()
      vi.mocked(rm).mockImplementationOnce(async (directory) => {
        await disk.promise
        rmSync(directory, { recursive: true })
      })
      agree('off')
      await sessions.stop(id)
      await begin()
      disk.resolve()
      await settle()
      expect(onDisk()).toEqual([])
      expect(gone).toEqual([[id]])
    })
  })

  describe('what is stored', () => {
    beforeEach(() => agree('on'))

    it('is everything that was said, unchanged after a restart', async () => {
      const before = Date.now()
      const id = await begin()
      say(HELLO)
      engine.emit({ type: 'gap', gap: GAP })
      await sessions.setDirections(id, [ZH_EN])
      await vi.waitFor(() => expect(sessions.getSnapshot().state.phase).toBe('running'))
      engine.emit({ type: 'segment', segment: BYE })
      engine.emit({ type: 'failed', reason: 'connection_lost' })
      const { segments, clock } = sessions.getSnapshot()
      await quit()
      await launch()

      const head = {
        sessionId: id,
        startedAt: expect.toSatisfy((at: number) => at >= before && at <= Date.now()),
        durationMs: clock.elapsedMs,
        engine: { id: 'engine', name: 'Engine', kind: 'local' },
        directions: [ZH_EN],
        segmentCount: 2,
        gapCount: 1
      }
      expect(await transcripts.list()).toEqual([head])
      expect(segments).toMatchObject([HELLO, { ...BYE, id: 'run-1:b' }])
      await expect(transcripts.read(id)).resolves.toEqual({ ...head, segments, gaps: [GAP] })
    })

    it('contains a session that was running when the application quit', async () => {
      const id = await begin()
      say(HELLO, BYE)
      await quit()
      await launch()
      await expect(transcripts.read(id)).resolves.toMatchObject({ segments: [HELLO, BYE] })
    })

    it.each(['running', 'stopping'] as const)(
      'contains the first sentence when the application quits before its translation (%s)',
      async (phase) => {
        const untranslated = segment('a', 1, ['Hello there.'], { startMs: 100, endMs: 900 })
        const translated = Promise.withResolvers<void>()
        engine.run.stop.mockReturnValue(translated.promise)
        const id = await begin()
        say(untranslated)
        if (phase === 'stopping') void sessions.stop(id)
        expect(sessions.getSnapshot().state.phase).toBe(phase)
        await quit()
        translated.resolve()
        await launch()
        await expect(transcripts.read(id)).resolves.toMatchObject({ segments: [untranslated] })
      }
    )

    it('loses at most a minute when the application crashes', async () => {
      const id = await begin()
      say(HELLO)
      await passMinute()
      say(BYE)
      // No service is stopped.
      await launch()
      await expect(transcripts.read(id)).resolves.toMatchObject({ segments: [HELLO] })
    })

    it('contains the gap that is reported in answer to the end of the session', async () => {
      sessions.onStateChanged((state) => {
        if (state.phase === 'stopped') sessions.reportGap(state.sessionId, GAP)
      })
      const id = await meet()
      await passMinute()
      await expect(transcripts.read(id)).resolves.toMatchObject({ gaps: [GAP] })
    })

    it('contains the gap that is only known a moment after the end, also when the next session follows at once', async () => {
      const id = await meet()
      broadcast.mockClear()
      sessions.reportGap(id, GAP)
      await expect(transcripts.read(id)).resolves.toMatchObject({ segments: [HELLO], gaps: [GAP] })
      expect(broadcast).toHaveBeenCalledWith('ai.interpretation.transcript.changed', undefined)

      const next = await meet()
      sessions.reportGap(next, GAP)
      await begin()
      await expect(transcripts.read(next)).resolves.toMatchObject({ gaps: [GAP] })
    })

    it('contains the gap that arrives when the next session has already replaced the text', async () => {
      const id = await meet(HELLO, BYE)
      const before = await transcripts.read(id)
      const next = await begin()
      say(HELLO)
      broadcast.mockClear()
      const late = { ...GAP, reason: 'audio-lost', missing: 'system' } as const
      sessions.reportGap(id, late)
      await expect(transcripts.read(id)).resolves.toEqual({ ...before, gaps: [late], gapCount: 1 })
      expect((await transcripts.list())[0]).toMatchObject({ sessionId: id, gapCount: 1 })
      expect(broadcast).toHaveBeenCalledWith('ai.interpretation.transcript.changed', undefined)

      await sessions.stop(next)
      await expect(transcripts.read(next)).resolves.toMatchObject({ segments: [HELLO], gaps: [] })
    })

    it('contains who spoke and their name when that is only known after the end, also when the next session follows at once', async () => {
      const id = await meet(BYE)
      broadcast.mockClear()
      sessions.labelSpeaker(id, 'b', 'voice-1')
      const speaker = { id: 'voice-1', number: 1, match: 'none' }
      expect((await transcripts.read(id)).segments[0].speaker).toEqual(speaker)
      expect(broadcast).toHaveBeenCalledWith('ai.interpretation.transcript.changed', undefined)

      sessions.renameSpeaker(id, 'voice-1', 'Anna')
      await begin()
      expect((await transcripts.read(id)).segments[0].speaker).toEqual({ ...speaker, name: 'Anna', match: 'manual' })

      sessions.reportGap(id, GAP)
      const { segments, gaps } = await transcripts.read(id)
      expect(segments[0].speaker).toEqual({ ...speaker, name: 'Anna', match: 'manual' })
      expect(gaps).toEqual([GAP])
    })

    it('no longer contains a speaker whose label is taken back after the end', async () => {
      const id = await meet(BYE)
      sessions.labelSpeaker(id, 'b', 'voice-1')
      sessions.labelSpeaker(id, 'b', undefined)
      await begin()
      expect((await transcripts.read(id)).segments[0]).not.toHaveProperty('speaker')
    })

    it('keeps the numbers of speakers, and counts them in a file from before they had one', async () => {
      const later = (id: string, startMs: number) =>
        segment(id, 1, [`${id}.`], { final: true, startMs, endMs: startMs + 500 })
      const id = await meet(BYE, later('c', 4_000), later('d', 5_000))
      sessions.labelSpeaker(id, 'd', 'voice-9')
      for (const caption of ['b', 'c']) sessions.labelSpeaker(id, caption, 'voice-3')
      sessions.renameSpeaker(id, 'voice-3', 'Anna')
      await begin()
      const speakersOf = async () => (await transcripts.read(id)).segments.map(({ speaker }) => speaker)
      const anna = { id: 'voice-3', name: 'Anna', match: 'manual' }
      const other = { id: 'voice-9', match: 'none' }
      const withNumbers = (first: number, second: number) => [
        { ...anna, number: first },
        { ...anna, number: first },
        { ...other, number: second }
      ]
      expect(await speakersOf()).toEqual(withNumbers(2, 1))

      const file = path.join(root, id, 'transcript.jsonl')
      const older = readFileSync(file, 'utf8').replaceAll(/,"number":\d+/g, '')
      expect(older).not.toContain('"number"')
      writeFileSync(file, older)
      expect(await speakersOf()).toEqual(withNumbers(1, 2))
      sessions.reportGap(id, GAP)
      expect(await speakersOf()).toEqual(withNumbers(1, 2))
    })

    it('brings nothing back when a label or a name arrives after the text was deleted', async () => {
      const id = await meet(BYE)
      sessions.labelSpeaker(id, 'b', 'voice-1')
      await transcripts.delete(id)
      sessions.labelSpeaker(id, 'b', 'voice-2')
      expect(() => sessions.renameSpeaker(id, 'voice-1', 'Anna')).toThrow('invalid_request')
      await settle()
      expect(onDisk()).toEqual([])
    })

    it('leaves a damaged transcript alone when its last gap arrives', async () => {
      const id = await meet()
      const file = path.join(root, id, 'transcript.jsonl')
      writeFileSync(file, '{"half')
      await begin()
      sessions.reportGap(id, GAP)
      await settle()
      expect(readFileSync(file, 'utf8')).toBe('{"half')
    })

    it('does not look for a deleted transcript when its last gap arrives', async () => {
      const id = await meet()
      await begin()
      await transcripts.delete(id)
      vi.mocked(mockMainLoggerService.warn).mockClear()
      sessions.reportGap(id, GAP)
      await settle()
      expect(onDisk()).toEqual([])
      expect(mockMainLoggerService.warn).not.toHaveBeenCalled()
    })

    it.each(['reading-aloud', 'from-a-later-version'])('contains a gap with the reason "%s"', async (reason) => {
      const gap = { ...GAP, reason } as never
      const id = await begin()
      say(HELLO)
      engine.emit({ type: 'gap', gap })
      await sessions.stop(id)
      expect(await listed()).toEqual([id])
      await expect(transcripts.read(id)).resolves.toMatchObject({ segments: [HELLO], gaps: [gap] })
    })

    it('contains the words that the end cut off, but no session without any', async () => {
      const cutOff = segment('c', 1, ['We should '], { startMs: 5_000 })
      const id = await begin()
      say(cutOff)
      await passMinute()
      expect(onDisk()).toEqual([])
      await sessions.stop(id)
      await expect(transcripts.read(id)).resolves.toMatchObject({ segments: [cutOff] })

      const silent = await begin()
      engine.emit({ type: 'segment', segment: segment('d', 1, [' '], { final: true }) })
      engine.emit({ type: 'gap', gap: GAP })
      await sessions.stop(silent)
      expect(await listed()).toEqual([id])
    })

    it('is the text of its own session, however long the disk takes', async () => {
      const disk = Promise.withResolvers<void>()
      const id = await begin()
      say(HELLO)
      vi.mocked(atomicWriteFile).mockReturnValueOnce(disk.promise)
      vi.advanceTimersByTime(MINUTE)
      say(BYE)
      await sessions.stop(id)
      await begin()
      say(segment('next', 1, ['Next meeting.'], { final: true }))
      disk.resolve()
      await expect(transcripts.read(id)).resolves.toMatchObject({ sessionId: id, segments: [HELLO, BYE] })
      expect(gone).toEqual([])
    })

    it('does not change while nothing new happens', async () => {
      await begin()
      say(HELLO)
      await passMinute()
      await passMinute()
      expect(atomicWriteFile).toHaveBeenCalledOnce()
    })

    it('waits for the next minute with the labels that come while people still speak', async () => {
      const id = await begin()
      say(BYE)
      sessions.labelSpeaker(id, 'b', 'voice-1')
      await settle()
      expect(atomicWriteFile).not.toHaveBeenCalled()
      await passMinute()
      expect(atomicWriteFile).toHaveBeenCalledOnce()
    })

    it('can be read only by the account of the user', async () => {
      const id = await meet()
      // Windows has no such modes; there the home folder is private.
      const isPrivate = (file: string) => process.platform === 'win32' || (statSync(file).mode & 0o077) === 0
      expect(isPrivate(transcripts.directoryOf(id))).toBe(true)
      expect(isPrivate(path.join(transcripts.directoryOf(id), 'transcript.jsonl'))).toBe(true)
    })

    it('stays when another session starts right away and when the plugin is switched off', async () => {
      const first = await begin()
      say(HELLO)
      await sessions.stop(first)
      const second = await begin()
      say(BYE)
      switchPlugin(false)

      await expect(transcripts.read(first)).resolves.toMatchObject({ segments: [HELLO] })
      await expect(transcripts.read(second)).resolves.toMatchObject({ segments: [BYE] })
      expect(sessions.getSnapshot().segments).toEqual([])
      expect(gone).toEqual([])
    })
  })

  describe('problems', () => {
    beforeEach(() => agree('on'))
    const fail = (code: string) =>
      vi.mocked(atomicWriteFile).mockRejectedValueOnce(Object.assign(new Error('write'), { code }))

    it.each([
      ['ENOSPC', 'disk-full'],
      ['EACCES', 'no-access'],
      ['EIO', 'unknown']
    ])('tells why a transcript is not stored (%s), and stores it on the next attempt', async (code, problem) => {
      fail(code)
      const id = await meet()
      expect(result()).toEqual({ sessionId: id, problem })
      expect(sessions.getSnapshot().segments).toMatchObject([HELLO])

      await transcripts.retry()
      expect(result()).toEqual({ sessionId: id })
      await expect(transcripts.read(id)).resolves.toMatchObject({ segments: [HELLO] })
    })

    it('leaves nothing behind when the first attempt fails, and announces the text once it is gone', async () => {
      fail('ENOSPC')
      const id = await meet()
      expect(onDisk()).toEqual([])
      expect(await listed()).toEqual([])
      await begin()
      await settle()
      expect(gone).toEqual([[id]])
    })

    it('leaves the previous file as it is when writing fails', async () => {
      const id = await begin()
      say(HELLO)
      await passMinute()
      fail('ENOSPC')
      say(BYE)
      await sessions.stop(id)
      await expect(transcripts.read(id)).resolves.toMatchObject({ segments: [HELLO] })
    })

    it('lists unreadable transcripts after the others, and tells them from missing ones', async () => {
      const [damaged, newer, empty, aimless] = [await meet(), await meet(), await meet(), await meet()]
      const readable = await meet()
      const fileOf = (id: string) => path.join(transcripts.directoryOf(id), 'transcript.jsonl')
      writeFileSync(fileOf(damaged), readFileSync(fileOf(damaged), 'utf8').split('\n')[0].slice(0, -5))
      writeFileSync(fileOf(newer), readFileSync(fileOf(newer), 'utf8').replace('"format":1', '"format":2'))
      rmSync(fileOf(empty))
      const directions = JSON.stringify([EN_ZH])
      writeFileSync(fileOf(aimless), readFileSync(fileOf(aimless), 'utf8').replace(directions, '[]'))
      mkdirSync(path.join(root, 'not-a-session'))

      const items = await transcripts.list()
      expect(items[0]).toMatchObject({ sessionId: readable, segmentCount: 1 })
      expect(items.slice(1)).toHaveLength(4)
      expect(items.slice(1)).toEqual(
        expect.arrayContaining([damaged, newer, empty, aimless].map((sessionId) => ({ sessionId, unreadable: true })))
      )
      for (const id of [damaged, newer, empty, aimless]) {
        await expect(transcripts.read(id)).rejects.toMatchObject({ reason: 'transcript_unreadable' })
        await transcripts.delete(id)
      }
      await expect(transcripts.read(UNKNOWN)).rejects.toMatchObject({ reason: 'transcript_not_found' })
      expect(await listed()).toEqual([readable])
    })

    it('deletes no other session for a file that names one', async () => {
      const [first, second] = [await meet(), await meet()]
      const fileOf = (id: string) => path.join(transcripts.directoryOf(id), 'transcript.jsonl')
      writeFileSync(fileOf(first), readFileSync(fileOf(second)))

      expect(await transcripts.list()).toEqual([
        expect.objectContaining({ sessionId: second, segmentCount: 1 }),
        { sessionId: first, unreadable: true }
      ])
      await expect(transcripts.read(first)).rejects.toMatchObject({ reason: 'transcript_unreadable' })
      await transcripts.delete(first)
      expect(onDisk()).toEqual([second])
    })

    it('does not read a file from which sentences are missing', async () => {
      const id = await meet(HELLO, BYE)
      const file = path.join(transcripts.directoryOf(id), 'transcript.jsonl')
      writeFileSync(file, readFileSync(file, 'utf8').split('\n').slice(0, 2).join('\n'))
      await expect(transcripts.read(id)).rejects.toMatchObject({ reason: 'transcript_unreadable' })
    })

    it('never logs what was said', async () => {
      fail('ENOSPC')
      const id = await meet()
      await transcripts.retry()
      const file = path.join(transcripts.directoryOf(id), 'transcript.jsonl')
      // The parser quotes the place where it gave up.
      writeFileSync(file, readFileSync(file, 'utf8').replace('"Hello there."', 'Hello there.'))
      await expect(transcripts.read(id)).rejects.toThrow()
      await transcripts.list()
      await transcripts.delete(id)

      const levels = [mockMainLoggerService.error, mockMainLoggerService.warn, mockMainLoggerService.info]
      const logged = levels.flatMap((level) => vi.mocked(level).mock.calls).flat()
      expect(logged.length).toBeGreaterThan(0)
      const text = logged.map((value) => (value instanceof Error ? String(value.stack) : JSON.stringify(value))).join()
      expect(text).not.toMatch(/Hello|你好/)
    })
  })

  describe('deleting', () => {
    it('removes the whole folder, the text in memory and the entry in the list', async () => {
      agree('on')
      const other = await meet()
      const id = await meet()
      const minutes = path.join(transcripts.directoryOf(id), 'minutes.json')
      writeFileSync(minutes, '{}')
      broadcast.mockClear()
      await transcripts.delete(id)

      expect(await listed()).toEqual([other])
      expect(sessions.getSnapshot().segments).toEqual([])
      expect(() => writeFileSync(minutes, '{}')).toThrow()
      expect(broadcast.mock.calls.map(([name]) => name)).toContain('ai.interpretation.transcript.changed')
      await expect(transcripts.read(id)).rejects.toMatchObject({ reason: 'transcript_not_found' })
      expect(gone).toEqual([[id]])
    })

    it('does not bring a transcript back that was deleted right after the session', async () => {
      agree('on')
      const id = await begin()
      say(HELLO)
      await sessions.stop(id)
      await transcripts.delete(id)
      sessions.reportGap(id, GAP)
      await passMinute()
      expect(onDisk()).toEqual([])
    })

    it('is refused while the session is active, which is not listed either', async () => {
      agree('on')
      const id = await begin()
      say(HELLO)
      await passMinute()
      expect(onDisk()).toEqual([id])
      expect(await listed()).toEqual([])
      await expect(transcripts.read(id)).rejects.toMatchObject({ reason: 'transcript_not_found' })
      await expect(transcripts.delete(id)).rejects.toMatchObject({ reason: 'invalid_request' })
      await transcripts.deleteAll()
      expect(onDisk()).toEqual([id])
      expect(sessions.getSnapshot().segments).toMatchObject([HELLO])
      expect(gone).toEqual([])
    })

    it('removes all of them at once, also text that is only in memory', async () => {
      agree('on')
      const kept = [await meet(), await meet()]
      agree('off')
      const unkept = await meet()
      await transcripts.deleteAll()
      expect(onDisk()).toEqual([])
      expect(sessions.getSnapshot().segments).toEqual([])
      expect(gone.flat().toSorted()).toEqual([...kept, unkept].toSorted())
    })
  })

  describe('text that is gone for good', () => {
    it.each([
      ['another session starts', () => begin()],
      ['it is cleared', async (id: string) => sessions.clearTranscript(id)],
      ['the plugin is switched off', async () => switchPlugin(false)],
      ['it is deleted', async (id: string) => transcripts.delete(id)]
    ])('is announced once when %s, if it was not kept', async (_how, lose) => {
      const id = await meet()
      await lose(id)
      await settle()
      expect(gone).toEqual([[id]])

      await transcripts.delete(id)
      expect(gone).toEqual([[id]])
    })

    it('is not announced when a kept session leaves the memory, only when it is deleted', async () => {
      agree('on')
      const first = await meet()
      const second = await meet()
      sessions.clearTranscript(second)
      await settle()
      expect(gone).toEqual([])

      await transcripts.delete(first)
      expect(gone).toEqual([[first]])
    })
  })
})
