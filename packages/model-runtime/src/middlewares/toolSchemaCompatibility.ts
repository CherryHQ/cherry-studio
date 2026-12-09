import {
  InvalidArgumentError,
  type JSONSchema7,
  type JSONSchema7Definition,
  type LanguageModelV3CallOptions,
  UnsupportedFunctionalityError
} from '@ai-sdk/provider'
import type { LanguageModelMiddleware } from 'ai'

import { noopLogger, type RuntimeLogger } from '../host'
import {
  normalizeRootObjectSchema,
  resolveLocalPointer,
  resolveRefTarget,
  stripIncompatibleSchemaPatterns
} from '../tools/toolSchema'

export interface ToolSchemaCompatibilityOptions {
  readonly isGeminiEndpoint: boolean
  readonly isChatGeminiModel: boolean
  readonly isCherryInChatEndpoint: boolean
  readonly isResponsesEndpoint: boolean
  readonly providerId?: string
  readonly logger?: RuntimeLogger
}

/** Rejected by Gemini, unenforced everywhere else. */
const ALWAYS_UNSUPPORTED = ['$schema', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'uniqueItems']

/** Gemini's function-declaration Schema has no field for these (issue #20939). */
const GEMINI_UNSUPPORTED = new Set(['propertyNames', 'additionalProperties'])

/** Gemini-backed chat relays may reject record key constraints. */
const CHAT_GEMINI_UNSUPPORTED = new Set(['propertyNames'])

const CHERRYIN_CHAT_MAX_TOOL_STRING_LENGTH = 10_000

const OBJECT_KEYWORDS = new Set([
  'properties',
  'required',
  'patternProperties',
  'additionalProperties',
  'minProperties',
  'maxProperties',
  'propertyNames',
  'dependencies',
  'dependentRequired',
  'dependentSchemas',
  'unevaluatedProperties'
])

/** Outside the strict-mode subset (`format`, `enum`, `const` stay). */
const STRICT_UNSUPPORTED = new Set([
  ...ALWAYS_UNSUPPORTED,
  'minimum',
  'maximum',
  'minLength',
  'maxLength',
  'pattern',
  'minItems',
  'maxItems',
  'minProperties',
  'maxProperties',
  'default'
])

/** Keys whose value is a map of schemas — recurse into the values, never filter the keys. */
const SCHEMA_MAPS = new Set([
  'properties',
  'patternProperties',
  '$defs',
  'definitions',
  'dependentSchemas',
  'dependencies'
])
/** Keys whose value is an array of schemas. */
const SCHEMA_LISTS = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems'])
/** Keys whose value is a schema (`items` may also be an array of schemas in draft-07). */
const SCHEMA_VALUES = new Set([
  'items',
  'additionalItems',
  'additionalProperties',
  'contains',
  'propertyNames',
  'not',
  'if',
  'then',
  'else'
])

type MapSchemaNode = (node: JSONSchema7, original: JSONSchema7) => JSONSchema7

function mapSchemas(schema: JSONSchema7Definition, mapNode: MapSchemaNode): JSONSchema7Definition {
  if (typeof schema !== 'object' || schema === null) return schema

  const result: Record<string, unknown> = {}
  let changed = false
  for (const [key, value] of Object.entries(schema)) {
    let next = value
    if (SCHEMA_MAPS.has(key) && typeof value === 'object' && value !== null) {
      next = mapSchemaMap(value as Record<string, JSONSchema7Definition>, mapNode)
    } else if (SCHEMA_LISTS.has(key) && Array.isArray(value)) {
      next = mapSchemaList(value, mapNode)
    } else if (SCHEMA_VALUES.has(key)) {
      next = Array.isArray(value) ? mapSchemaList(value, mapNode) : mapSchemas(value, mapNode)
    }
    if (next !== value) changed = true
    result[key] = next
  }
  const mapped = mapNode(result, schema)
  if (mapped !== (result as JSONSchema7)) changed = true
  return changed ? mapped : schema
}

function mapSchemaList(list: unknown[], mapNode: MapSchemaNode): unknown[] {
  let changed = false
  const next = list.map((item) => {
    const mapped = mapSchemas(item as JSONSchema7Definition, mapNode)
    if (mapped !== item) changed = true
    return mapped
  })
  return changed ? next : list
}

function mapSchemaMap(
  map: Record<string, JSONSchema7Definition>,
  mapNode: MapSchemaNode
): Record<string, JSONSchema7Definition> {
  let changed = false
  const next: Record<string, JSONSchema7Definition> = {}
  for (const [key, value] of Object.entries(map)) {
    next[key] = mapSchemas(value, mapNode)
    if (next[key] !== value) changed = true
  }
  return changed ? next : map
}

function dropKeywords(node: JSONSchema7, keywords: ReadonlySet<string>): JSONSchema7 {
  let changed = false
  const kept: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(node)) {
    if (keywords.has(key) || (key === 'required' && value === null)) {
      changed = true
      continue
    }
    kept[key] = value
  }
  return changed ? kept : node
}

function stripKeywords(schema: JSONSchema7Definition, keywords: ReadonlySet<string>): JSONSchema7Definition {
  return mapSchemas(schema, (node) => dropKeywords(node, keywords))
}

function uniformEnumType(values: unknown[]): 'integer' | 'number' | 'boolean' | undefined {
  if (values.length === 0) return undefined
  if (values.every((value) => typeof value === 'boolean')) return 'boolean'
  if (values.every((value) => typeof value === 'number' && Number.isInteger(value))) return 'integer'
  if (values.every((value) => typeof value === 'number')) return 'number'
  return undefined
}

function stripNonStringEnums(node: JSONSchema7): JSONSchema7 {
  const values = node.enum !== undefined ? node.enum : node.const !== undefined ? [node.const] : undefined
  if (!Array.isArray(values)) return node
  const nullable = node.type === undefined && values.includes(null)
  const kind = uniformEnumType(nullable ? values.filter((value) => value !== null) : values)
  if (kind === undefined) return node

  const replacement: JSONSchema7 = { ...node }
  delete replacement.enum
  delete replacement.const
  if (replacement.type === undefined) replacement.type = nullable ? [kind, 'null'] : kind
  return replacement
}

function normalizeGeminiEnum(node: JSONSchema7, isGeminiEndpoint: boolean): JSONSchema7 {
  const { enum: values, type, ...rest } = node
  if (!Array.isArray(values)) return node

  const declared = typeof type === 'string' ? [type] : type
  const groups = new Map<Extract<JSONSchema7['type'], string>, NonNullable<JSONSchema7['enum']>>()
  let compatibleValues = 0
  let hasComplexValues = false
  for (const value of values) {
    if (typeof value === 'object' && value !== null) {
      const kind = Array.isArray(value) ? 'array' : 'object'
      if (!declared || declared.includes(kind)) hasComplexValues = true
      continue
    }
    let kind: Extract<JSONSchema7['type'], string>
    if (value === null) kind = 'null'
    else if (typeof value === 'number') {
      kind =
        Number.isInteger(value) && declared?.includes('integer') && !declared.includes('number') ? 'integer' : 'number'
    } else {
      kind = typeof value === 'boolean' ? 'boolean' : 'string'
    }
    if (declared && !declared.includes(kind)) continue
    compatibleValues++
    const group = groups.get(kind)
    if (group) group.push(value)
    else groups.set(kind, [value])
  }

  if (!hasComplexValues && groups.size > 0) {
    const sdkAccepts = groups.size === 1 || (type === undefined && groups.size === 2 && groups.has('null'))
    if (sdkAccepts && !Array.isArray(type) && compatibleValues === values.length) return node

    const branches = [...groups].map(([kind, members]): JSONSchema7 => {
      if (kind === 'string' || kind === 'null') return { type: kind, enum: members }
      return { type: kind, description: `Allowed values (JSON): ${JSON.stringify(members)}.` }
    })
    if (branches.length === 1 && (type !== undefined || node.$ref === undefined)) {
      const [branch] = branches
      const description = [node.description, branch.description].filter(Boolean).join(' ')
      const shared = isGeminiEndpoint && Array.isArray(type) ? dropKeywords(rest, OBJECT_KEYWORDS) : rest
      return { ...shared, ...branch, ...(description && { description }) }
    }
    if (
      node.$ref === undefined &&
      node.const === undefined &&
      node.anyOf === undefined &&
      node.allOf === undefined &&
      node.oneOf === undefined &&
      node.format === undefined &&
      node.minLength === undefined
    ) {
      return { ...(isGeminiEndpoint ? dropKeywords(rest, OBJECT_KEYWORDS) : rest), anyOf: branches }
    }
  }

  return describeEnum(node)
}

function describeEnum(node: JSONSchema7): JSONSchema7 {
  const { enum: values, const: constant, type, ...rest } = node
  const descriptions = [node.description]
  if (values !== undefined) descriptions.push(`Original enum values (JSON): ${JSON.stringify(values)}.`)
  if (constant !== undefined) descriptions.push(`Required value (JSON): ${JSON.stringify(constant)}.`)
  const members = values ?? [constant]
  const objects =
    members.length > 0 && members.every((value) => typeof value === 'object' && value !== null && !Array.isArray(value))
  return {
    ...rest,
    type: type ?? (node.$ref || node.anyOf || node.allOf || node.oneOf ? undefined : objects ? 'object' : 'string'),
    description: descriptions.filter(Boolean).join(' ')
  }
}

function isGeminiCompatibleEnum(node: JSONSchema7): boolean {
  const values = node.enum ?? (node.const !== undefined ? [node.const] : undefined)
  if (values === undefined) return true

  const { type } = node
  const allows = (kind: Extract<JSONSchema7['type'], string>) =>
    type === undefined || type === kind || (Array.isArray(type) && type.includes(kind))
  if (values.length > 0 && values.every((value) => value === null)) return allows('null')
  const nullable = (Array.isArray(type) && type.includes('null')) || (type === undefined && values.includes(null))
  const members = nullable ? values.filter((value) => value !== null) : values
  return members.length > 0 && allows('string') && members.every((value) => typeof value === 'string')
}

function expandTypeArrays(node: JSONSchema7): JSONSchema7 {
  const type = node.type
  if (!Array.isArray(type) || type.length === 0 || type.some((entry) => typeof entry !== 'string')) return node
  if (node.anyOf !== undefined) return node

  const rest: JSONSchema7 = { ...node }
  delete rest.type
  const shared = dropKeywords(rest, OBJECT_KEYWORDS)
  if (type.length === 1) return { ...(type[0] === 'object' ? rest : shared), type: type[0] }

  const branches = type.map((entry) =>
    entry === 'null' ? { type: entry } : { ...(entry === 'object' ? rest : shared), type: entry }
  )
  return { ...shared, anyOf: branches }
}

const GEMINI_DEFINITION_REF = /^#\/(\$defs|definitions)\/([^/]+)$/

function normalizeReachableGeminiAnyOf(root: JSONSchema7, toolName: string): JSONSchema7 {
  const referenceRoot = { ...root }
  const visited = new Set<string>()

  function visitDefinition(ref: string) {
    const match = GEMINI_DEFINITION_REF.exec(ref)
    if (!match) return
    const key = match[1] === '$defs' ? '$defs' : 'definitions'
    let name: string
    try {
      name = decodeURIComponent(match[2])
    } catch {
      return
    }
    if (name.includes('/') || /~(?![01])/u.test(name)) return
    name = name.replace(/~1/g, '/').replace(/~0/g, '~')

    const original = root[key]
    const id = `${key}/${name}`
    if (!original || !Object.hasOwn(original, name) || visited.has(id)) return
    visited.add(id)
    const mapped = visit(original[name])
    if (mapped !== original[name]) {
      if (referenceRoot[key] === original) referenceRoot[key] = { ...original }
      referenceRoot[key]![name] = mapped
    }
  }

  function visit(schema: JSONSchema7Definition): JSONSchema7Definition {
    if (typeof schema !== 'object' || schema === null) return schema
    if (typeof schema.$ref === 'string') visitDefinition(schema.$ref)

    let mapped = schema
    for (const [key, value] of Object.entries(schema)) {
      if (key === '$defs' || key === 'definitions') continue
      let next = value
      if (SCHEMA_MAPS.has(key) && typeof value === 'object' && value !== null) {
        const children = value as Record<string, JSONSchema7Definition>
        const mappedChildren = Object.entries(children).map(([name, child]) => [name, visit(child)] as const)
        if (mappedChildren.some(([name, child]) => child !== children[name])) next = Object.fromEntries(mappedChildren)
      } else if (SCHEMA_LISTS.has(key) || SCHEMA_VALUES.has(key)) {
        if (Array.isArray(value)) {
          const children = value.map(visit)
          if (children.some((child, index) => child !== value[index])) next = children
        } else if (SCHEMA_VALUES.has(key)) {
          next = visit(value)
        }
      }
      if (next !== value) {
        if (mapped === schema) mapped = { ...schema }
        Object.assign(mapped, { [key]: next })
      }
    }
    return normalizeGeminiAnyOf(mapped, referenceRoot, toolName)
  }

  let mapped = visit(root) as JSONSchema7
  for (const key of ['$defs', 'definitions'] as const) {
    if (referenceRoot[key] !== root[key]) mapped = { ...mapped, [key]: referenceRoot[key] }
  }
  return mapped
}

function normalizeGeminiAnyOf(node: JSONSchema7, root: Record<string, unknown>, toolName: string): JSONSchema7 {
  if (!Array.isArray(node.anyOf)) return node

  let changed = false
  const anyOf = node.anyOf.map((branch, index): JSONSchema7Definition => {
    if (typeof branch !== 'object' || branch === null) return branch
    const fail = (reason: string): never => {
      const location = `Tool "${toolName}" anyOf[${index}].required`
      throw new UnsupportedFunctionalityError({
        functionality: location,
        message: `${location}: ${reason}`
      })
    }
    let effective = branch
    if (typeof branch.$ref === 'string') {
      const resolved = GEMINI_DEFINITION_REF.test(branch.$ref)
        ? resolveRefTarget({ ...branch }, root, new Set()).resolved
        : undefined
      if (typeof resolved !== 'object' || resolved === null) {
        if (Object.hasOwn(branch, 'required')) fail('cannot resolve $ref')
        return branch
      }
      effective = resolved
    }
    if (!Object.hasOwn(effective, 'required')) return branch

    const { required, type, ...rest } = effective
    if (!Array.isArray(required) || required.some((key) => typeof key !== 'string')) {
      return fail('expected an array of property names')
    }
    if (typeof type === 'string' && type !== 'object') {
      changed = true
      return { ...rest, type }
    }
    if (type !== 'object' && !(type === undefined && node.type === 'object')) {
      return fail('the branch has no object type')
    }

    const properties = effective.properties ?? {}
    const inherited = required
      .filter((key) => !Object.hasOwn(properties, key))
      .map((key) => {
        if (!node.properties || !Object.hasOwn(node.properties, key)) {
          return fail(`property "${key}" is not declared`)
        }
        return [key, node.properties[key]] as const
      })
    if (type === 'object' && inherited.length === 0) return branch

    changed = true
    return {
      ...effective,
      type: 'object',
      properties: { ...properties, ...Object.fromEntries(inherited) }
    }
  })
  return changed ? { ...node, anyOf } : node
}

function isGeminiArraySchema(schema: JSONSchema7): boolean {
  return schema.type === 'array' || (Array.isArray(schema.type) && schema.type.includes('array'))
}

function hasGeminiArrayItems(items: JSONSchema7['items']): boolean {
  if (items === true) return true
  if (typeof items !== 'object' || items === null || Array.isArray(items)) return false
  return typeof items.type === 'string' || (Array.isArray(items.type) && items.type.length > 0)
}

function hasIncompatibleGeminiArray(schema: JSONSchema7Definition): boolean {
  if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) return false

  const objectSchema = schema
  if (isGeminiArraySchema(objectSchema) && !hasGeminiArrayItems(objectSchema.items)) return true

  return Object.entries(objectSchema).some(([key, value]) => {
    if (SCHEMA_MAPS.has(key) && typeof value === 'object' && value !== null && !Array.isArray(value)) {
      return Object.values(value).some((entry) => hasIncompatibleGeminiArray(entry as JSONSchema7Definition))
    }
    if (SCHEMA_LISTS.has(key) && Array.isArray(value)) {
      return value.some((entry) => hasIncompatibleGeminiArray(entry as JSONSchema7Definition))
    }
    if (SCHEMA_VALUES.has(key)) {
      return Array.isArray(value)
        ? value.some((entry) => hasIncompatibleGeminiArray(entry as JSONSchema7Definition))
        : hasIncompatibleGeminiArray(value as JSONSchema7Definition)
    }
    return false
  })
}

function normalizeCherryInToolMaxLength(schema: JSONSchema7Definition, toolName: string): JSONSchema7Definition {
  const references = new Set<unknown>()
  let hasDynamicReference = false
  let hasUncertainReferenceScope = false
  const normalized = mapSchemas(schema, (node, original) => {
    if (node.$ref !== undefined) references.add(node.$ref)
    hasDynamicReference ||= '$dynamicRef' in node || '$recursiveRef' in node
    hasUncertainReferenceScope ||=
      (original !== schema && node.$id !== undefined) ||
      'unevaluatedItems' in node ||
      'unevaluatedProperties' in node ||
      'contentSchema' in node
    const changesBoundedContains = 'maxContains' in original && node.contains !== original.contains
    if (
      node.not !== original.not ||
      node.if !== original.if ||
      node.oneOf !== original.oneOf ||
      changesBoundedContains
    ) {
      throw new InvalidArgumentError({
        argument: 'maxLength',
        message: `Tool "${toolName}" has a maxLength above 10000 inside not, if, oneOf, or a contains subschema limited by maxContains that cannot be removed safely.`
      })
    }
    const { maxLength, ...rest } = node
    if (maxLength === undefined) return node
    if (!Number.isInteger(maxLength) || maxLength < 0) {
      throw new InvalidArgumentError({
        argument: 'maxLength',
        message: `Tool "${toolName}" has an invalid maxLength. Expected a non-negative integer.`
      })
    }
    return maxLength > CHERRYIN_CHAT_MAX_TOOL_STRING_LENGTH ? rest : node
  })
  if (normalized === schema) return schema

  const hasUnsafeReference = [...references].some((ref) => {
    if (typeof ref !== 'string' || !/^#\/(?:\$defs|definitions)\/(?:[A-Za-z0-9._-]|~[01])+$/.test(ref)) return true
    const target = resolveLocalPointer(schema, ref)
    const isSchema =
      typeof target === 'boolean' || (typeof target === 'object' && target !== null && !Array.isArray(target))
    return !isSchema || target !== resolveLocalPointer(normalized, ref)
  })
  if (hasDynamicReference || hasUnsafeReference || (references.size > 0 && hasUncertainReferenceScope)) {
    throw new InvalidArgumentError({
      argument: 'maxLength',
      message: `Tool "${toolName}" has a maxLength above 10000 in a schema with references that cannot be removed safely.`
    })
  }
  return normalized
}

export function normalizeToolSchemas(
  params: LanguageModelV3CallOptions,
  options: ToolSchemaCompatibilityOptions
): LanguageModelV3CallOptions {
  const tools = params.tools
  if (!tools) return params

  const {
    isGeminiEndpoint,
    isChatGeminiModel,
    isCherryInChatEndpoint,
    isResponsesEndpoint,
    providerId,
    logger = noopLogger
  } = options

  let changed = false
  const droppedTools: string[] = []
  const describedTools: string[] = []
  const transformedTools: NonNullable<LanguageModelV3CallOptions['tools']> = []
  for (const tool of tools) {
    if (tool.type !== 'function') {
      transformedTools.push(tool)
      continue
    }
    let inputSchema: JSONSchema7Definition = normalizeRootObjectSchema(tool.inputSchema)
    if (isGeminiEndpoint && hasIncompatibleGeminiArray(inputSchema)) {
      changed = true
      droppedTools.push(tool.name)
      continue
    }
    const keywords = tool.strict === true ? STRICT_UNSUPPORTED : new Set(ALWAYS_UNSUPPORTED)
    inputSchema = stripKeywords(inputSchema, keywords)
    if (isCherryInChatEndpoint) inputSchema = normalizeCherryInToolMaxLength(inputSchema, tool.name)
    inputSchema = stripIncompatibleSchemaPatterns(inputSchema)
    if (isGeminiEndpoint) inputSchema = stripKeywords(inputSchema, GEMINI_UNSUPPORTED)
    if (isGeminiEndpoint || isChatGeminiModel) {
      inputSchema = mapSchemas(inputSchema, (node) => {
        const normalized = normalizeGeminiEnum(node, isGeminiEndpoint)
        return isGeminiEndpoint ? expandTypeArrays(normalized) : normalized
      })
    }
    if (isGeminiEndpoint) {
      inputSchema = normalizeReachableGeminiAnyOf(inputSchema as JSONSchema7, tool.name)
      let described = false
      inputSchema = mapSchemas(inputSchema, (node) => {
        const stripped = stripNonStringEnums(node)
        if (isGeminiCompatibleEnum(stripped)) return stripped
        described = true
        return describeEnum(stripped)
      })
      if (described) describedTools.push(tool.name)
    }
    if (isChatGeminiModel) inputSchema = stripKeywords(inputSchema, CHAT_GEMINI_UNSUPPORTED)
    const optOutOfStrict = isResponsesEndpoint && tool.strict === undefined
    if (inputSchema === tool.inputSchema && !optOutOfStrict) transformedTools.push(tool)
    else {
      changed = true
      transformedTools.push({
        ...tool,
        inputSchema: inputSchema as JSONSchema7,
        ...(optOutOfStrict ? { strict: false } : {})
      })
    }
  }

  if (droppedTools.length > 0) {
    logger.warn('Dropped tools with Gemini-incompatible array schemas', {
      providerId,
      toolNames: droppedTools
    })
  }
  if (describedTools.length > 0) {
    logger.warn('Moved Gemini-incompatible enum values into tool descriptions', {
      providerId,
      toolNames: describedTools
    })
  }

  return changed ? { ...params, tools: transformedTools } : params
}

export function createToolSchemaCompatibilityMiddleware(
  options: ToolSchemaCompatibilityOptions
): LanguageModelMiddleware {
  return {
    specificationVersion: 'v3',
    transformParams: async ({ params }) => normalizeToolSchemas(params, options)
  }
}
