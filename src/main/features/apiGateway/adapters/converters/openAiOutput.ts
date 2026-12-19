import { UnsupportedFunctionalityError } from '@ai-sdk/provider'
import { jsonSchema, Output } from 'ai'

import type OpenAI from '@cherrystudio/openai'
import type { ResponseFormatJSONSchema } from '@cherrystudio/openai/resources'

import type { StreamTextOptions } from '../interfaces'

type OutputFormat =
  | Exclude<OpenAI.Responses.ResponseFormatTextConfig, { type: 'json_schema' }>
  | ({ type: 'json_schema' } & ResponseFormatJSONSchema['json_schema'])

export function openAiOutput(format: OutputFormat | null | undefined): StreamTextOptions['output'] {
  switch (format?.type) {
    case undefined:
    case 'text':
      return undefined
    case 'json_object':
      return Output.json()
    case 'json_schema':
      if (!format.schema)
        throw new UnsupportedFunctionalityError({ functionality: 'JSON schema output without a schema' })
      return Output.object({ schema: jsonSchema(format.schema), name: format.name, description: format.description })
    default:
      throw new UnsupportedFunctionalityError({ functionality: 'OpenAI output format' })
  }
}
