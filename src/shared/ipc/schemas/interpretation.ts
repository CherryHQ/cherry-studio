import * as z from 'zod'

import type {
  CaptionWindowPlacement,
  InterpretationEngineInfo,
  InterpretationModelChoice,
  InterpretationSessionEvent,
  InterpretationSessionState,
  InterpretationSnapshot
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
  /**
   * Names a speaker in all captions of the session that is active or ended last. An empty name takes it away.
   * Every window receives `speaker`. Refused for a speaker that has no caption.
   */
  'ai.interpretation.session.rename_speaker': defineRoute({
    input: session.extend({ speakerId: z.string().min(1).max(256), name: z.string().trim().max(64) }),
    output: z.void()
  }),
  /** Deletes the text of the session that ended last. Every window receives `cleared`. Refused while it is active. */
  'ai.interpretation.session.clear_transcript': defineRoute({ input: session, output: z.void() }),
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
  /**
   * Whether clicks go to the application behind the window. The page still hears where the pointer is, except on
   * Linux: there the window could not be used any more.
   */
  'ai.interpretation.caption_window.pass_clicks': defineRoute({ input: z.boolean(), output: z.void() })
}

export type InterpretationEventSchemas = {
  'ai.interpretation.session_event': InterpretationSessionEvent
  /** Sent to the caption window after it moved or a display changed. */
  'ai.interpretation.caption_window.placed': CaptionWindowPlacement
}
