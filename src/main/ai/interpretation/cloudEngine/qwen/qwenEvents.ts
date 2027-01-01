import * as z from 'zod'

const PREFIX = 'conversation.item.input_audio_transcription'

/** What the engine reads from https://help.aliyun.com/zh/model-studio/live-translator-server-events. */
const qwenEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('session.created') }),
  z.object({ type: z.literal('session.updated') }),
  z.object({ type: z.literal('session.finished') }),
  z.object({
    type: z.literal('input_audio_buffer.speech_started'),
    item_id: z.string(),
    audio_start_ms: z.number().nonnegative(),
    speaker_id: z.number().nullish()
  }),
  z.object({
    type: z.literal('input_audio_buffer.speech_stopped'),
    item_id: z.string(),
    audio_end_ms: z.number().nonnegative()
  }),
  z.object({ type: z.literal(`${PREFIX}.delta`), item_id: z.string(), delta: z.string() }),
  z.object({
    type: z.literal(`${PREFIX}.completed`),
    item_id: z.string(),
    transcript: z.string(),
    language: z.string().nullish()
  }),
  z.object({ type: z.literal(`${PREFIX}.failed`), item_id: z.string() }),
  /** Links a translation to the original before it. */
  z.object({
    type: z.literal('conversation.item.created'),
    previous_item_id: z.string().nullish(),
    item: z.object({ id: z.string(), role: z.string().nullish() })
  }),
  z.object({ type: z.literal('response.text.delta'), response_id: z.string(), item_id: z.string(), delta: z.string() }),
  z.object({ type: z.literal('response.text.done'), response_id: z.string(), item_id: z.string(), text: z.string() }),
  z.object({
    type: z.literal('response.done'),
    response: z.object({
      id: z.string(),
      status: z.string().nullish(),
      output: z.array(z.object({ id: z.string() })).nullish()
    })
  }),
  z.object({
    type: z.literal('error'),
    error: z.object({ code: z.string().nullish(), message: z.string().nullish() })
  })
])

export type QwenEvent = z.infer<typeof qwenEventSchema>

const KNOWN_TYPES: ReadonlySet<string> = new Set(
  qwenEventSchema.options.map(({ shape }) => shape.type.value satisfies string)
)
const typeSchema = z.object({ type: z.string() })

/** `ignored` are events that the engine has no use for; `broken` ones should have been readable. */
export type QwenMessage =
  | { readonly kind: 'event'; readonly event: QwenEvent }
  | { readonly kind: 'ignored' }
  | { readonly kind: 'broken'; readonly type?: string }

export function readQwenMessage(text: string): QwenMessage {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    return { kind: 'broken' }
  }
  const type = typeSchema.safeParse(json).data?.type
  if (type === undefined) return { kind: 'broken' }
  if (!KNOWN_TYPES.has(type)) return { kind: 'ignored' }
  const event = qwenEventSchema.safeParse(json)
  return event.success ? { kind: 'event', event: event.data } : { kind: 'broken', type }
}
