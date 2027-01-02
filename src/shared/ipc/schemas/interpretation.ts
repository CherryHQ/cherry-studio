import * as z from 'zod'

import type {
  CaptionWindowPlacement,
  InterpretationCaptureRequest,
  InterpretationEngineInfo,
  InterpretationMicrophoneState,
  InterpretationMicrophoneTestSound,
  InterpretationSessionEvent,
  InterpretationSessionState,
  InterpretationSnapshot,
  InterpretationSystemSoundState
} from '@shared/ai/interpretation'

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
/** 100 milliseconds of mono 16 kHz audio. */
export const CAPTURE_CHUNK_FRAMES = 1600
const captureChunk = z
  .instanceof(Float32Array)
  .refine((samples) => samples.length === CAPTURE_CHUNK_FRAMES && samples.every(Number.isFinite))

export const interpretationRequestSchemas = {
  'ai.interpretation.engine.list': defineRoute({
    input: z.void(),
    output: z.custom<InterpretationEngineInfo[]>()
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
    input: z.enum(['start', 'move', 'end', 'cancel']),
    output: z.void()
  }),
  'ai.interpretation.caption_window.move_by': defineRoute({
    input: z.strictObject({ x: z.number().int().min(-100).max(100), y: z.number().int().min(-100).max(100) }),
    output: z.void()
  }),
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
  })
}

export type InterpretationEventSchemas = {
  'ai.interpretation.session_event': InterpretationSessionEvent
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
}
