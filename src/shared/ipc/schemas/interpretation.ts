import * as z from 'zod'

import type {
  CaptionPlace,
  CaptionWindowPlacement,
  InterpretationCaptureRequest,
  InterpretationEngineInfo,
  InterpretationMicrophoneState,
  InterpretationMicrophoneTestSound,
  InterpretationModelChoice,
  InterpretationSessionEvent,
  InterpretationSessionState,
  InterpretationSnapshot,
  InterpretationSystemSoundState,
  InterpretationTranscript,
  InterpretationTranscriptItem,
  SpokenReadingRequest,
  SpokenSample,
  SpokenTranslationState,
  SpokenVoiceList
} from '@shared/ai/interpretation'
import {
  type KeptMinutes,
  MINUTES_CHANGES_MAX,
  MINUTES_REQUEST_MAX_LENGTH,
  MINUTES_SECTIONS,
  MINUTES_TEMPLATE_SECTIONS,
  type MinutesReceiver,
  type MinutesRunState,
  type MinutesTemplate
} from '@shared/ai/interpretationMinutes'

import { defineRoute } from '../define'

const languageTag = z
  .string()
  .max(64)
  .regex(/^[a-zA-Z]{2,8}(?:-[a-zA-Z0-9]{1,8})*$/)
const directions = z
  .array(z.strictObject({ source: languageTag, target: languageTag }))
  .min(1)
  .max(2)
const session = z.strictObject({ sessionId: z.uuid() })
const sessionState = z.custom<InterpretationSessionState>()
const cssPixels = z.number().finite().nonnegative()
const capture = z.strictObject({ captureId: z.uuid() })
const check = z.strictObject({ checkId: z.uuid() })
const microphoneTest = z.strictObject({ testId: z.uuid() })
const ownWords = z.string().max(MINUTES_REQUEST_MAX_LENGTH)
const minutesOptions = z.strictObject({
  template: z.enum(Object.keys(MINUTES_TEMPLATE_SECTIONS) as [MinutesTemplate, ...MinutesTemplate[]]),
  without: z.array(z.enum(MINUTES_SECTIONS)).max(MINUTES_SECTIONS.length).readonly().optional(),
  language: languageTag.nullable(),
  request: ownWords.optional(),
  changes: z.array(ownWords).max(MINUTES_CHANGES_MAX).readonly().optional()
})
/** The receiver that the person was shown, and whether they have just agreed to it. */
const agreement = z.strictObject({ receiverId: z.string().min(1).max(4096), confirm: z.boolean().optional() })
const minutesText = z
  .array(z.union([z.string().max(10_000), z.strictObject({ speakerId: z.string().max(256) })]))
  .min(1)
  .max(200)
  .readonly()
/** 100 milliseconds of mono 16 kHz audio. */
export const CAPTURE_CHUNK_FRAMES = 1600
const dragStep = z.enum(['start', 'move', 'end', 'cancel'])
const screenPixels = z.number().int().min(-100_000).max(100_000)
const screenRect = z.strictObject({
  x: screenPixels,
  y: screenPixels,
  width: screenPixels.positive(),
  height: screenPixels.positive()
})
const captureChunk = z
  .instanceof(Float32Array)
  .refine((samples) => samples.length === CAPTURE_CHUNK_FRAMES && samples.every(Number.isFinite))

export const interpretationRequestSchemas = {
  'ai.interpretation.engine.list': defineRoute({
    input: z.void(),
    output: z.custom<InterpretationEngineInfo[]>()
  }),
  /** For settings: the models each engine can work with, installed or not. */
  'ai.interpretation.engine.list_models': defineRoute({
    input: z.void(),
    output: z.custom<InterpretationModelChoice[]>()
  }),
  /** Resolves once the session is admitted, in phase `starting`. Later outcomes arrive as `state` events. */
  'ai.interpretation.session.start': defineRoute({
    input: z.strictObject({
      engineId: z.string().min(1).max(256),
      directions
    }),
    output: sessionState
  }),
  /** Resolves in phase `switching`. The end of the change arrives as a `state` event. */
  'ai.interpretation.session.set_directions': defineRoute({
    input: session.extend({ directions }),
    output: sessionState
  }),
  'ai.interpretation.session.pause': defineRoute({ input: session, output: sessionState }),
  'ai.interpretation.session.resume': defineRoute({ input: session, output: sessionState }),
  /** Resolves when the session has ended and its last segment is settled. */
  'ai.interpretation.session.stop': defineRoute({ input: session, output: sessionState }),
  'ai.interpretation.session.get_snapshot': defineRoute({
    input: z.void(),
    output: z.custom<InterpretationSnapshot>()
  }),
  /** Kept transcripts of sessions that have ended, latest first. */
  'ai.interpretation.transcript.list': defineRoute({
    input: z.void(),
    output: z.custom<InterpretationTranscriptItem[]>()
  }),
  'ai.interpretation.transcript.read': defineRoute({ input: session, output: z.custom<InterpretationTranscript>() }),
  /** Tries again to keep the last session. `interpretation.transcript.result` in the shared cache has the outcome. */
  'ai.interpretation.transcript.retry': defineRoute({ input: z.void(), output: z.void() }),
  /** From the disk, from memory and from every window. Refused while the session is active. */
  'ai.interpretation.transcript.delete': defineRoute({ input: session, output: z.void() }),
  'ai.interpretation.transcript.delete_all': defineRoute({ input: z.void(), output: z.void() }),
  /** Who would get the text of a session now. Rejects with the reason if no model can write minutes. */
  'ai.interpretation.minutes.get_receiver': defineRoute({ input: z.void(), output: z.custom<MinutesReceiver>() }),
  /** The last run, of whatever session. */
  'ai.interpretation.minutes.get_run': defineRoute({ input: z.void(), output: z.custom<MinutesRunState>() }),
  'ai.interpretation.minutes.read': defineRoute({ input: session, output: z.custom<KeptMinutes | null>() }),
  /** Resolves once the run has begun. `get_run` has its outcome, and `read` what it wrote. */
  'ai.interpretation.minutes.start': defineRoute({
    input: agreement.extend({
      sessionId: z.uuid(),
      options: minutesOptions,
      allowShort: z.boolean().optional()
    }),
    output: z.void()
  }),
  /** Writes what is missing after a failure or a cancellation. */
  'ai.interpretation.minutes.retry': defineRoute({ input: agreement, output: z.void() }),
  'ai.interpretation.minutes.cancel': defineRoute({ input: z.void(), output: z.void() }),
  'ai.interpretation.minutes.edit_point': defineRoute({
    input: session.extend({
      /** Of the version that the person sees. */
      writtenAt: z.number(),
      pointId: z.string().max(64),
      edit: z.union([
        z.strictObject({ text: minutesText }),
        z.strictObject({ owner: minutesText.nullable() }),
        z.strictObject({ due: z.string().max(1000).nullable() }),
        z.strictObject({ deleted: z.literal(true) })
      ])
    }),
    output: z.void()
  }),
  /** Goes back to the minutes before. Doing it again undoes it. */
  'ai.interpretation.minutes.restore_previous': defineRoute({ input: session, output: z.void() }),
  'ai.interpretation.minutes.delete': defineRoute({ input: session, output: z.void() }),
  /** Turns automatic minutes on. Turning them off is a preference. */
  'ai.interpretation.minutes.allow_automatic': defineRoute({ input: agreement, output: z.void() }),
  'ai.interpretation.microphone.get_state': defineRoute({
    input: z.void(),
    output: z.custom<InterpretationMicrophoneState>()
  }),
  /** Opens the system's own page for microphone permission. */
  'ai.interpretation.microphone.open_settings': defineRoute({ input: z.void(), output: z.void() }),
  /**
   * Lets the calling window open the microphone without a session, to see what would count as speech. Use
   * `testInterpretationMicrophone()` of the renderer. Rejects while audio is in use.
   */
  'ai.interpretation.microphone.begin_test': defineRoute({ input: z.void(), output: microphoneTest }),
  /** Null when the test is over and the microphone has to be closed. */
  'ai.interpretation.microphone.write_test': defineRoute({
    input: microphoneTest.extend({ startFrame: z.number().int().nonnegative(), samples: captureChunk }),
    output: z.custom<InterpretationMicrophoneTestSound | null>()
  }),
  'ai.interpretation.microphone.finish_test': defineRoute({ input: microphoneTest, output: z.void() }),
  'ai.interpretation.system_sound.get_state': defineRoute({
    input: z.void(),
    output: z.custom<InterpretationSystemSoundState>()
  }),
  /** Opens the system's own page for the permission. Only macOS has one. */
  'ai.interpretation.system_sound.open_settings': defineRoute({ input: z.void(), output: z.void() }),
  /**
   * Lets the calling window open system sound once, to find out whether the system allows it and whether this
   * application's own sound is left out. Use `checkSystemSound()`
   * of the renderer. Rejects while audio is in use.
   */
  'ai.interpretation.system_sound.begin_check': defineRoute({ input: z.void(), output: check }),
  'ai.interpretation.system_sound.finish_check': defineRoute({
    input: check.extend({ allowed: z.boolean(), ownSoundExcluded: z.boolean() }),
    output: z.custom<InterpretationSystemSoundState>()
  }),
  /** Starts with the saved engine and languages, or brings the captions of the active session to the front. */
  'ai.interpretation.caption_window.open_session': defineRoute({ input: z.void(), output: z.void() }),
  /** For any window that lets people choose the place, with or without a session. */
  'ai.interpretation.caption_window.get_place': defineRoute({ input: z.void(), output: z.custom<CaptionPlace>() }),
  /** Moves an open caption window at once. The result is the place inside the display. */
  'ai.interpretation.caption_window.set_place': defineRoute({
    input: z.strictObject({
      /** Null for the bottom of the display with the pointer. */
      box: screenRect.nullable(),
      width: z.number().int().min(1).max(100).nullable()
    }),
    output: z.custom<CaptionPlace>()
  }),
  /**
   * Names a speaker in all captions of the session that is active or ended last. An empty name takes it away.
   * Every window receives `speaker`. Refused for a speaker that has no caption.
   */
  'ai.interpretation.session.rename_speaker': defineRoute({
    input: session.extend({ speakerId: z.string().min(1).max(256), name: z.string().trim().max(64) }),
    output: z.void()
  }),
  // The routes below act on the calling window and do nothing for any other window than the caption window.
  /** Sizes the window around what it shows. The captions stay where they are on the screen. */
  'ai.interpretation.caption_window.set_layout': defineRoute({
    input: z.strictObject({
      /** Absent for the usual width of the captions. */
      width: cssPixels.optional(),
      height: cssPixels,
      /** Room beside the captions, on the side the main process chooses. */
      stripHeight: cssPixels
    }),
    output: z.custom<CaptionWindowPlacement | null>()
  }),
  /**
   * The main process reads the pointer's position itself, so `move` only says that it changed. `start` comes with
   * every press, and `cancel` ends one that was no drag.
   */
  'ai.interpretation.caption_window.drag': defineRoute({
    input: dragStep,
    output: z.void()
  }),
  /** Widens the captions with the pointer, in the same steps. The width is saved at the `end`. */
  'ai.interpretation.caption_window.drag_side': defineRoute({
    input: z.strictObject({ side: z.enum(['left', 'right']), step: dragStep }),
    output: z.void()
  }),
  'ai.interpretation.caption_window.move_by': defineRoute({
    input: z.strictObject({ x: z.number().int().min(-100).max(100), y: z.number().int().min(-100).max(100) }),
    output: z.void()
  }),
  /** Moves the right side by a share of the display, in percent. The captions stay centred if they are. */
  'ai.interpretation.caption_window.widen_by': defineRoute({
    input: z.number().int().min(-100).max(100),
    output: z.void()
  }),
  /**
   * Whether clicks go to the application behind the window. The page still hears where the pointer is, except on
   * Linux: there the window could not be used any more.
   */
  'ai.interpretation.caption_window.pass_clicks': defineRoute({ input: z.boolean(), output: z.void() }),
  /** Says that the page can capture now. Returns what to capture; later requests arrive as events. */
  'ai.interpretation.capture.attach': defineRoute({
    input: z.void(),
    output: z.custom<readonly InterpretationCaptureRequest[]>()
  }),
  'ai.interpretation.capture.report': defineRoute({
    input: capture.extend({
      event: z.discriminatedUnion('type', [
        z.strictObject({
          type: z.literal('opened'),
          device: z.string().max(512),
          deviceId: z.string().max(512).optional(),
          ownSoundExcluded: z.boolean().optional()
        }),
        z.strictObject({ type: z.enum(['default-changed', 'denied']) }),
        z.strictObject({ type: z.literal('unavailable'), quietSince: z.number().int().nonnegative().optional() }),
        z.strictObject({ type: z.literal('closed'), frames: z.number().int().nonnegative() })
      ])
    }),
    output: z.void()
  }),
  /** `startFrame` counts every frame of this capture, also those that were dropped. Returns whether to go on. */
  'ai.interpretation.capture.write': defineRoute({
    input: capture.extend({
      startFrame: z.number().int().nonnegative(),
      /** `Date.now()` when its last frame was captured. */
      capturedAt: z.number().int().nonnegative(),
      samples: captureChunk
    }),
    output: z.boolean()
  }),
  'ai.interpretation.spoken.get_state': defineRoute({
    input: z.void(),
    output: z.custom<SpokenTranslationState>()
  }),
  'ai.interpretation.spoken.list_voices': defineRoute({
    input: z.strictObject({ language: languageTag }),
    output: z.custom<SpokenVoiceList>()
  }),
  /** With the saved voice and speed. Refused as busy while a session or a dictation would hear it. */
  'ai.interpretation.spoken.sample': defineRoute({
    input: z.strictObject({ language: languageTag, text: z.string().min(1).max(500) }),
    output: z.custom<SpokenSample>()
  }),
  /**
   * `output` says which device the page plays on, or null if the chosen one is missing. Send it when the page is
   * ready and after every change: it stops what is being read. `closed` says that the page plays nothing any more.
   */
  'ai.interpretation.spoken.report': defineRoute({
    input: z.discriminatedUnion('type', [
      z.strictObject({ type: z.literal('output'), deviceId: z.string().max(512).nullable() }),
      z.strictObject({ type: z.literal('closed') }),
      z.strictObject({ type: z.enum(['ended', 'failed']), readingId: z.uuid() })
    ]),
    output: z.void()
  })
}

export type InterpretationEventSchemas = {
  'ai.interpretation.session_event': InterpretationSessionEvent
  /** The list of kept transcripts is different. */
  'ai.interpretation.transcript.changed': void
  /** The last run or the minutes of a session are different. */
  'ai.interpretation.minutes.changed': void
  /** Sent to every window after someone moved or widened the captions. */
  'ai.interpretation.caption_window.place_changed': CaptionPlace
  /** Sent to the caption window after it moved or a display changed. */
  'ai.interpretation.caption_window.placed': CaptionWindowPlacement
  'ai.interpretation.microphone.state_changed': InterpretationMicrophoneState
  /** From 0 to 1, before gain, ten times a second while the microphone is on. */
  'ai.interpretation.microphone.level': number
  'ai.interpretation.system_sound.state_changed': InterpretationSystemSoundState
  /** From 0 to 1, before gain, ten times a second while system sound is on. */
  'ai.interpretation.system_sound.level': number
  /** Sent to the caption window before a session starts its engine. It answers with `finish_check`. */
  'ai.interpretation.system_sound.check_requested': { readonly checkId: string }
  /** Sent to the caption window: everything that is wanted now. What is not in the list ends. */
  'ai.interpretation.capture.requested': readonly InterpretationCaptureRequest[]
  /** Sent to the caption window. Null when it has to be silent at once. */
  'ai.interpretation.spoken.requested': SpokenReadingRequest | null
  'ai.interpretation.spoken.state_changed': SpokenTranslationState
}
