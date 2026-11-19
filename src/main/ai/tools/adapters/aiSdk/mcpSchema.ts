import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/client/validators/cf-worker'
import { jsonSchema, type JSONSchema7 } from 'ai'

import { normalizeRootObjectSchema } from '@main/ai/utils/toolSchema'

const jsonSchemaValidator = new CfWorkerJsonSchemaValidator({ shortcircuit: false })

export function createMcpJsonSchemaValidator<T = unknown>(schema: JSONSchema7) {
  const validate = jsonSchemaValidator.getValidator(schema as never)

  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- MCP tool inputs stay untyped until the selected server-provided JSON schema validator accepts them.
  return (value: unknown) => {
    const result = validate(value)
    return result.valid
      ? { success: true as const, value: result.data as T }
      : { success: false as const, error: new Error(result.errorMessage) }
  }
}

export function createMcpInputSchema(schema: JSONSchema7) {
  const normalized = normalizeRootObjectSchema(schema, { preserveRootRef: true })
  return jsonSchema<Record<string, unknown>>(normalized, {
    validate: createMcpJsonSchemaValidator<Record<string, unknown>>(normalized)
  })
}
