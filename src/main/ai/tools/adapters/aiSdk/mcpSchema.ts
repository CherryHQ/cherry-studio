import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/client/validators/cf-worker'
import { jsonSchema, type JSONSchema7 } from 'ai'

import { normalizeRootObjectSchema } from '@main/ai/utils/toolSchema'

const jsonSchemaValidator = new CfWorkerJsonSchemaValidator({ shortcircuit: false })

export function createMcpJsonSchemaValidator<T = unknown>(schema: JSONSchema7) {
  // SAFETY: CfWorker honors declared Draft-07 schemas, including tuple items; the SDK parameter declaration only models 2020-12.
  const validate = jsonSchemaValidator.getValidator<T>(schema as Parameters<typeof jsonSchemaValidator.getValidator>[0])

  return (value: unknown) => {
    const result = validate(value)

    return result.valid
      ? { success: true as const, value: result.data }
      : { success: false as const, error: new Error(result.errorMessage) }
  }
}

export function createMcpInputSchema(schema: JSONSchema7) {
  const normalized = normalizeRootObjectSchema(schema, { preserveRootRef: true })
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- Server-selected schemas define argument values dynamically; the validator below owns their runtime contract.
  return jsonSchema<Record<string, unknown>>(normalized, {
    // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- Validation does not provide a static TypeScript value type for arbitrary server-defined properties.
    validate: createMcpJsonSchemaValidator<Record<string, unknown>>(normalized)
  })
}
