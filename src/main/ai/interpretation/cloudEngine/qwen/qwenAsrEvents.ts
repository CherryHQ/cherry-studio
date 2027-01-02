import * as z from 'zod'

const wordSchema = z.object({
  text: z.string(),
  punctuation: z.string().nullish(),
  begin_time: z.number().nonnegative(),
  end_time: z.number().nonnegative().nullish(),
  fixed: z.boolean().nullish()
})

const sentenceSchema = z.object({
  sentence_id: z.number(),
  text: z.string(),
  begin_time: z.number().nonnegative(),
  end_time: z.number().nonnegative().nullish(),
  sentence_end: z.boolean().nullish(),
  /** Sent during silence, without any text. */
  heartbeat: z.boolean().nullish(),
  language: z.string().nullish(),
  words: z.array(wordSchema).nullish()
})

export type QwenAsrWord = z.infer<typeof wordSchema>
export type QwenAsrSentence = z.infer<typeof sentenceSchema>

/**
 * What the engine reads from
 * https://platform.qianwenai.com/docs/api-reference/speech-recognition/qwen-audio-asr-streaming/server-events.
 */
const eventSchema = z.discriminatedUnion('event', [
  z.object({ event: z.literal('task-started') }),
  z.object({ event: z.literal('task-finished') }),
  z.object({
    event: z.literal('task-failed'),
    error_code: z.string().nullish(),
    error_message: z.string().nullish()
  }),
  z.object({ event: z.literal('result-generated') })
])
const messageSchema = z.object({ header: eventSchema })
const resultSchema = z.object({ payload: z.object({ output: z.object({ sentence: sentenceSchema }) }) })
const nameSchema = z.object({ header: z.object({ event: z.string() }) })

const KNOWN_EVENTS: ReadonlySet<string> = new Set(
  eventSchema.options.map(({ shape }) => shape.event.value satisfies string)
)

/** `ignored` are messages that the engine has no use for; `broken` ones should have been readable. */
export type QwenAsrMessage =
  | { readonly kind: 'started' | 'finished' | 'ignored' }
  | { readonly kind: 'failed'; readonly code?: string; readonly message?: string }
  | { readonly kind: 'sentence'; readonly sentence: QwenAsrSentence }
  | { readonly kind: 'broken'; readonly type?: string }

export function readQwenAsrMessage(text: string): QwenAsrMessage {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    return { kind: 'broken' }
  }
  const type = nameSchema.safeParse(json).data?.header.event
  if (type === undefined) return { kind: 'broken' }
  if (!KNOWN_EVENTS.has(type)) return { kind: 'ignored' }
  const header = messageSchema.safeParse(json).data?.header
  switch (header?.event) {
    case 'task-started':
      return { kind: 'started' }
    case 'task-finished':
      return { kind: 'finished' }
    case 'task-failed':
      return { kind: 'failed', code: header.error_code ?? undefined, message: header.error_message ?? undefined }
    case 'result-generated': {
      const result = resultSchema.safeParse(json).data
      if (!result) return { kind: 'broken', type }
      const { sentence } = result.payload.output
      return sentence.heartbeat ? { kind: 'ignored' } : { kind: 'sentence', sentence }
    }
    default:
      return { kind: 'broken', type }
  }
}
