import * as z from 'zod'

import {
  type InterpretationMinutes,
  MINUTES_SECTIONS,
  MINUTES_TEMPLATE_SECTIONS,
  type MinutesOptions,
  type MinutesTemplate,
  type MinutesVersion,
  type SessionMinutes
} from '@shared/ai/interpretationMinutes'

/** Raise it when older versions of Cherry Studio could misread a file. They then call it unreadable. */
const FORMAT = 1

// Loose objects, so that fields added later survive without a new format.
const template = z.enum(Object.keys(MINUTES_TEMPLATE_SECTIONS) as [MinutesTemplate, ...MinutesTemplate[]])
const section = z.enum(MINUTES_SECTIONS)
const text = z.array(z.union([z.string(), z.looseObject({ speakerId: z.string() })]))
const sources = z.array(z.looseObject({ segmentId: z.string(), revision: z.number() }))
const options: z.ZodType<MinutesOptions> = z.looseObject({
  template,
  without: z.array(section).optional(),
  language: z.string().nullable(),
  request: z.string().optional(),
  changes: z.array(z.string()).optional()
})
const minutes: z.ZodType<InterpretationMinutes> = z.looseObject({
  sessionId: z.string(),
  template,
  language: z.string(),
  title: text.optional(),
  sections: z.array(
    z.looseObject({
      section,
      points: z.array(
        z.looseObject({
          id: z.string(),
          text,
          topic: text.optional(),
          owner: text.optional(),
          due: z.string().optional(),
          sources,
          unverified: z.literal(true).optional()
        })
      )
    })
  ),
  dropped: z.array(z.looseObject({ sources })),
  missing: z.array(
    z.looseObject({
      fromMs: z.number(),
      toMs: z.number(),
      reason: z.enum([
        'answer_invalid',
        'cancelled',
        'key_rejected',
        'model_failed',
        'model_unavailable',
        'no_credit',
        'offline',
        'service_busy',
        'too_long'
      ])
    })
  )
})
const version: z.ZodType<MinutesVersion> = z.looseObject({
  minutes,
  options,
  writer: z.looseObject({ modelName: z.string(), serviceName: z.string(), place: z.enum(['local', 'service']) }),
  writtenAt: z.number(),
  edited: z.literal(true).optional()
})
const file = z.object({ format: z.literal(FORMAT), current: version, previous: version.optional() })

export const writeMinutesFile = (value: SessionMinutes): string =>
  JSON.stringify({ format: FORMAT, ...value } satisfies z.input<typeof file>)

/** Throws when the file is damaged or has a newer format. */
export function readMinutesFile(content: string): SessionMinutes {
  const { format: _format, ...rest } = file.parse(JSON.parse(content))
  return rest
}
