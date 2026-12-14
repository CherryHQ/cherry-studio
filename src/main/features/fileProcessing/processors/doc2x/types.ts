import * as z from 'zod'

import type { FileInfo } from '@shared/types/file'

const Doc2xApiResponseSchema = <T extends z.ZodTypeAny>(data: T) =>
  z.object({
    code: z.string().min(1),
    data: data.optional(),
    msg: z.string().optional(),
    message: z.string().optional()
  })

const Doc2xTaskStatusSchema = z.enum(['processing', 'failed', 'success'])

const Doc2xUrlSchema = z
  .string()
  .min(1)
  .transform((value) => decodeEscapedUnicode(value))

const Doc2xParsePageUrlSchema = z.preprocess(
  (value) => (typeof value === 'string' && value.length === 0 ? undefined : value),
  Doc2xUrlSchema.optional()
)

const Doc2xExportUrlSchema = z.preprocess(
  (value) => (typeof value === 'string' && value.length === 0 ? undefined : value),
  Doc2xUrlSchema.optional()
)

const Doc2xPreuploadDataSchema = z.object({
  uid: z.string().min(1),
  url: Doc2xUrlSchema
})

export const Doc2xLayoutBlockSchema = z.object({
  id: z.string(),
  type: z.string(),
  text: z.string().default(''),
  bbox: z.array(z.number()).length(4),
  reading_order: z.number().int(),
  parent_id: z.string().default(''),
  src: z.string().default(''),
  linking: z.record(z.string(), z.unknown()).optional(),
  attributes: z.record(z.string(), z.unknown()).optional(),
  table_data: z
    .object({
      html: z.string()
    })
    .optional()
})

const Doc2xLayoutSchema = z.object({
  blocks: z.array(Doc2xLayoutBlockSchema)
})

const Doc2xParsePageSchema = z.object({
  url: Doc2xParsePageUrlSchema,
  page_idx: z.number(),
  page_width: z.number().optional(),
  page_height: z.number().optional(),
  md: z.string().optional(),
  score: z.number().optional(),
  layout: Doc2xLayoutSchema.optional()
})

const Doc2xParseResultSchema = z.object({
  version: z.string().optional(),
  pages: z.array(Doc2xParsePageSchema).default([]),
  inplace_pages: z.unknown().nullable().optional()
})

const Doc2xParseStatusDataSchema = z.object({
  status: Doc2xTaskStatusSchema,
  progress: z.number().int().min(0).max(100).optional(),
  detail: z.string().optional(),
  result: Doc2xParseResultSchema.optional()
})

const Doc2xExportStatusDataSchema = z.object({
  status: Doc2xTaskStatusSchema,
  url: Doc2xExportUrlSchema
})

export const Doc2xPreuploadResponseSchema = Doc2xApiResponseSchema(Doc2xPreuploadDataSchema)
export const Doc2xParseStatusResponseSchema = Doc2xApiResponseSchema(Doc2xParseStatusDataSchema)
export const Doc2xExportStatusResponseSchema = Doc2xApiResponseSchema(Doc2xExportStatusDataSchema)

type PreparedDoc2xContext = {
  apiHost: string
  apiKey: string
  signal?: AbortSignal
}

export type Doc2xFormulaLevel = 0 | 1 | 2

export type PreparedDoc2xStartContext = PreparedDoc2xContext & {
  file: FileInfo
  modelVersion?: string
  formulaLevel?: Doc2xFormulaLevel
  mergeCrossPageForms?: boolean
}

export type PreparedDoc2xQueryContext = PreparedDoc2xContext
export type Doc2xLayoutBlock = z.infer<typeof Doc2xLayoutBlockSchema>
export type Doc2xParsePage = z.infer<typeof Doc2xParsePageSchema>
export type Doc2xParseStatusResponse = z.infer<typeof Doc2xParseStatusResponseSchema>
export type Doc2xExportStatusResponse = z.infer<typeof Doc2xExportStatusResponseSchema>

export type Doc2xTaskStage = 'parsing' | 'exporting'

function decodeEscapedUnicode(value: string): string {
  if (!value.includes('\\u')) {
    return value
  }

  try {
    return JSON.parse(JSON.stringify(value).replace(/\\\\u([0-9a-fA-F]{4})/g, '\\u$1')) as string
  } catch {
    return value
  }
}
