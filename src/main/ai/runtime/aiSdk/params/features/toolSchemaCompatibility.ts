/**
 * Normalizes function-tool JSON Schemas into what providers actually accept.
 *
 * Every function tool loses `$schema` and the advisory keywords rejected by
 * Gemini's Schema proto (issue #10052), as well as non-portable regex `pattern`
 * keywords (such as `\u` escapes, lone surrogates, or invalid regexes) rejected
 * by strict provider schema validators (issue #24524).
 *
 * Strict tools additionally lose validation keywords outside the sampling
 * grammar subset accepted by Anthropic and OpenAI (issue #18037).
 *
 * Non-object, untyped, `$ref`, and combinator root schemas are normalized to an
 * explicit `type: 'object'` schema with a `properties` map (issue #21957,
 * #25073), preserving `$defs`/`definitions` and `additionalProperties` semantics.
 *
 * OpenAI Chat Completions, OpenAI Responses, and Anthropic Messages additionally
 * strip disallowed top-level root keywords (`oneOf`, `anyOf`, `allOf`, `enum`,
 * `const`, `not`), hoisting branch properties and merged `required` constraints
 * while keeping constraint summaries in `description` (issue #31195). Nested
 * schemas, local MCP validators, and native Gemini `anyOf` handling stay intact.
 *
 * Native Gemini replaces non-string `enum`/`const` with their bare type and
 * expands type arrays because its Schema proto requires concrete types.
 * Incompatible enums keep type-compatible choices, split by primitive type,
 * or carry their allowed values in the description when no enum can be sent.
 * Any `enum`/`const` the Google adapter would still reject moves to the description.
 * Local schema pointers are promoted into root definitions for native Gemini.
 * Unresolvable references omit the tool with a named notification.
 * Reachable `anyOf[*].required` constraints are normalized for native Gemini.
 * Unsafe constraints fail before fetch with the tool name and branch location.
 *
 * Native Gemini drops tools with untyped array items: no safe type can be inferred.
 * It drops `propertyNames` / `additionalProperties`, absent from its proto (#20939).
 *
 * Chat completions normalizes incompatible enums and `const` values, and drops
 * `propertyNames`, for recognizable Gemini raw model identities; opaque upstream
 * aliases stay unrecognized.
 *
 * Model recognition is a heuristic, not proof of endpoint schema support.
 * Removal intentionally relaxes key constraints instead of converting them losslessly.
 *
 * Responses, Ollama, Anthropic Messages and undefined endpoint scopes receive
 * no new treatment from the chat-completions pass.
 *
 * Responses (including Azure OpenAI) gets `strict: false` when `strict` is absent,
 * preventing its default strict mode from making optional fields required.
 *
 * Other endpoints never receive a `strict` key they didn't ask for.
 *
 * Supplied validators, including MCP's compiled validator, keep the original schema.
 * Caller-owned gateway tools remain the caller's validation responsibility.
 */

import {
  InvalidArgumentError,
  type JSONSchema7,
  type JSONSchema7Definition,
  type LanguageModelV3CallOptions,
  UnsupportedFunctionalityError
} from '@ai-sdk/provider'
import type { LanguageModelMiddleware } from 'ai'

import { application } from '@application'
import { definePlugin } from '@cherrystudio/ai-core'
import { loggerService } from '@logger'
import {
  hasMalformedSchemaResourceId,
  hasSchemaResourceId,
  normalizeRootObjectSchema,
  resolveLocalPointer,
  resolveRefTarget,
  stripIncompatibleSchemaPatterns,
  stripTopLevelObjectKeywords
} from '@main/ai/utils/toolSchema'
import { t } from '@main/i18n'
import { ENDPOINT_TYPE, isUniqueModelId } from '@shared/data/types/model'
import { isGeminiModel } from '@shared/utils/model'
import { isPlainRecord } from '@shared/utils/type'

import type { RequestFeature } from '../feature'
import type { RequestScope } from '../scope'

const logger = loggerService.withContext('toolSchemaCompatibility')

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

/**
 * Recurses only through schema-bearing keys, applying `mapNode` to every
 * schema node bottom-up — so a *property named* `minimum` survives while the
 * `minimum` **keyword** is only ever seen as a plain value. Returns the same
 * reference when nothing changed.
 */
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
    Object.defineProperty(result, key, { value: next, enumerable: true, writable: true, configurable: true })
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
    Object.defineProperty(next, key, {
      value: mapSchemas(value, mapNode),
      enumerable: true,
      writable: true,
      configurable: true
    })
    if (next[key] !== value) changed = true
  }
  return changed ? next : map
}

function dropKeywords(node: JSONSchema7, keywords: ReadonlySet<string>): JSONSchema7 {
  let changed = false
  const kept: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(node)) {
    if (
      keywords.has(key) ||
      (key === 'required' && value === null) ||
      (key === 'additionalProperties' &&
        typeof value === 'object' &&
        value !== null &&
        !Array.isArray(value) &&
        (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null) &&
        Object.keys(value).length === 0)
    ) {
      changed = true
      continue
    }
    Object.defineProperty(kept, key, { value, enumerable: true, writable: true, configurable: true })
  }
  return changed ? kept : node
}

function stripKeywords(schema: JSONSchema7Definition, keywords: ReadonlySet<string>): JSONSchema7Definition {
  return mapSchemas(schema, (node) => dropKeywords(node, keywords))
}

/** The single simple type shared by every value, if one exists. */
function uniformEnumType(values: unknown[]): 'integer' | 'number' | 'boolean' | undefined {
  if (values.length === 0) return undefined
  if (values.every((value) => typeof value === 'boolean')) return 'boolean'
  if (values.every((value) => typeof value === 'number' && Number.isInteger(value))) return 'integer'
  if (values.every((value) => typeof value === 'number')) return 'number'
  return undefined
}

/**
 * Gemini's Schema proto types `enum` as a string list — a numeric or boolean
 * `enum`/`const` 400s the whole request (`Invalid value at '…enum[0]'
 * (TYPE_STRING)`, e.g. zod `z.union([z.literal(1), z.literal(2)])`). Replaces
 * it with the bare type (nullable when an untyped enum also lists `null`);
 * the original zod schema still validates locally.
 */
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
    // The SDK already handles one primitive type and an optional null in untyped enums.
    const sdkAccepts = groups.size === 1 || (type === undefined && groups.size === 2 && groups.has('null'))
    if (sdkAccepts && !Array.isArray(type) && compatibleValues === values.length) return node

    const branches = [...groups].map(([kind, members]): JSONSchema7 => {
      if (kind === 'string' || kind === 'null') return { type: kind, enum: members }
      // Gemini's function declaration only guarantees string enums.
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

/** Drops `enum`/`const`, keeping their values in the description. */
function describeEnum(node: JSONSchema7): JSONSchema7 {
  const { enum: values, const: constant, type, ...rest } = node
  const descriptions = [node.description]
  if (values !== undefined) descriptions.push(`Original enum values (JSON): ${JSON.stringify(values)}.`)
  if (constant !== undefined) descriptions.push(`Required value (JSON): ${JSON.stringify(constant)}.`)
  // Arrays stay `string`: Gemini requires typed `items`, which a bare value cannot supply.
  const members = values ?? [constant]
  const objects =
    members.length > 0 && members.every((value) => typeof value === 'object' && value !== null && !Array.isArray(value))
  return {
    ...rest,
    type: type ?? (node.$ref || node.anyOf || node.allOf || node.oneOf ? undefined : objects ? 'object' : 'string'),
    description: descriptions.filter(Boolean).join(' ')
  }
}

/**
 * Mirrors `@ai-sdk/google`'s `addEnumToSchema`, which throws for the whole
 * request, narrowed to the string and null enums Gemini's proto accepts.
 */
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

/**
 * Gemini's Schema proto has no `const` field (issue #29266). Convert a
 * compatible string `const` to a single-value `enum`; otherwise drop `const`
 * and keep the required value in the description.
 */
function normalizeChatGeminiConst(node: JSONSchema7): JSONSchema7 {
  if (!Object.hasOwn(node, 'const')) return node
  const { const: constant, ...rest } = node
  if (constant === undefined) return rest
  if (
    rest.enum === undefined &&
    typeof constant === 'string' &&
    !rest.$ref &&
    !rest.anyOf &&
    !rest.allOf &&
    !rest.oneOf
  ) {
    const asEnum: JSONSchema7 = { ...rest, enum: [constant] }
    if (isGeminiCompatibleEnum(asEnum)) return asEnum
  }
  const described = describeEnum(node)
  const inferredType = node.type === undefined ? (constant === null ? 'null' : uniformEnumType([constant])) : undefined
  return inferredType && described.type === 'string' ? { ...described, type: inferredType } : described
}

/**
 * Gemini's Schema proto requires a concrete `type` — a draft-07 type array
 * (third-party MCP servers advertise nullable scalars as
 * `type: ["number", "null"]`) reaches `convertJSONSchemaToOpenAPISchema`, which
 * maps the array into an `anyOf` without ever setting a top-level `type`, and
 * the request 400s with "didn't specify the schema type field" (issue #21394).
 * Rewrites the array into explicit `anyOf` branches — one per listed type,
 * each carrying the node's other keywords — which the converter already folds
 * into `nullable` + a typed schema. Nullability survives as its own branch;
 * the original zod schema still validates locally.
 */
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

function parseGeminiDefinitionReference(ref: string): { key: '$defs' | 'definitions'; name: string } | undefined {
  const match = GEMINI_DEFINITION_REF.exec(ref)
  if (!match) return undefined
  try {
    const name = decodeURIComponent(match[2])
    if (name.includes('/') || /~(?![01])/u.test(name)) return undefined
    return { key: match[1] === '$defs' ? '$defs' : 'definitions', name: name.replace(/~1/g, '/').replace(/~0/g, '~') }
  } catch {
    return undefined
  }
}

function isEmptyGeminiObject(node: JSONSchema7): boolean {
  return node.type === 'object' && Object.keys(node.properties ?? {}).length === 0 && !node.additionalProperties
}

function mapGeminiChildren(node: JSONSchema7, visit: (child: JSONSchema7Definition) => JSONSchema7Definition) {
  if (node.$ref === undefined && isEmptyGeminiObject(node)) return node
  let mapped = node
  for (const key of ['properties', 'items', 'allOf', 'anyOf', 'oneOf'] as const) {
    const value = node[key]
    if (!value) continue
    let next: unknown = value
    if (Array.isArray(value)) {
      const children = value.map((child) =>
        key === 'anyOf' && typeof child === 'object' && child?.type === 'null' ? child : visit(child)
      )
      if (children.some((child, i) => child !== value[i])) next = children
    } else if (key === 'properties') {
      const entries = Object.entries(node.properties!).map(([name, child]) => [name, visit(child)] as const)
      if (entries.some(([name, child]) => child !== node.properties![name])) next = Object.fromEntries(entries)
    } else {
      next = visit(value)
    }
    if (next !== value) mapped = { ...mapped, [key]: next }
  }
  return mapped
}

function normalizeGeminiReferences(root: JSONSchema7): JSONSchema7 {
  const pending = new Map<string, JSONSchema7Definition>()
  const references = new Map<string, string>()
  const reservedNames = new Set(Object.keys(root.$defs ?? {}))
  mapSchemas(root, (node) => {
    const definition = typeof node.$ref === 'string' && parseGeminiDefinitionReference(node.$ref)
    if (definition && definition.key === '$defs') reservedNames.add(definition.name)
    return node
  })

  function rewrite(schema: JSONSchema7Definition): JSONSchema7Definition {
    if (typeof schema !== 'object' || schema === null) return schema
    if (schema !== root && hasSchemaResourceId(schema)) return schema
    const mapped = mapGeminiChildren(schema, rewrite)
    const ref = schema.$ref
    if (typeof ref !== 'string') return mapped
    const target = resolveLocalPointer(root, ref, { stopAtNestedResource: true })
    if (typeof target !== 'boolean' && (typeof target !== 'object' || target === null || Array.isArray(target))) {
      return mapped
    }
    if (parseGeminiDefinitionReference(ref)) {
      pending.set(ref, target)
      return mapped
    }
    let name = references.get(ref)
    if (name === undefined) {
      let index = references.size
      do {
        name = `cherry_ref_${index++}`
      } while (reservedNames.has(name))
      reservedNames.add(name)
      references.set(ref, name)
      pending.set(`#/$defs/${name}`, target)
    }
    return { ...mapped, $ref: `#/$defs/${name}` }
  }

  // Map iteration also visits newly discovered definitions, once per pointer, without expanding shared paths.
  const rewriteRoot = rewrite(root) as JSONSchema7
  const result = { ...rewriteRoot }
  for (const [ref, target] of pending) {
    const { key, name } = parseGeminiDefinitionReference(ref)!
    const mapped = rewrite(target)
    if (mapped === root[key]?.[name]) continue
    if (result[key] === root[key]) result[key] = { ...root[key] }
    result[key]![name] = mapped
  }
  return result.$defs === root.$defs && result.definitions === root.definitions ? rewriteRoot : result
}

function hasUnsupportedGeminiReference(root: JSONSchema7, checkConversionBudget = true): boolean {
  // Google charges repeated expansions too. Memoizing only the pointer would miss sibling overrides.
  let remaining = 10_000
  let remainingSize = 1_000_000
  const exceedsBudget = (depth: number) => remaining < 0 || remainingSize < 0 || depth > 100
  const consume = (value: unknown, depth = 0): boolean => {
    if (value === undefined) return false
    remaining--
    remainingSize -= typeof value === 'string' ? value.length * 6 + 2 : 32
    if (exceedsBudget(depth)) return true
    if (Array.isArray(value)) return value.some((child) => consume(child, depth + 1))
    if (typeof value === 'object' && value !== null) {
      return Object.entries(value).some(([key, child]) => consume(key, depth + 1) || consume(child, depth + 1))
    }
    return false
  }
  // The SDK bounds the raw input separately from its expanded output.
  if (checkConversionBudget && consume(root)) return true
  remaining = 10_000
  remainingSize = 1_000_000
  const visit = (
    schema: JSONSchema7Definition,
    references = new Set<string>(),
    depth = 0,
    nested = false
  ): boolean | 'recursive' => {
    // Before final enum normalization, bound traversal without charging metadata that may be removed.
    remaining--
    if (checkConversionBudget) remainingSize -= 128
    else if (typeof schema === 'object' && schema !== null) {
      remaining -= 1 + Number(schema.type !== undefined) + Number(schema.$ref !== undefined)
    }
    if (exceedsBudget(depth)) return true
    if (typeof schema !== 'object' || schema === null) return false
    if (
      checkConversionBudget &&
      consume([
        schema.$ref,
        schema.type,
        schema.description,
        schema.required,
        schema.format,
        schema.const,
        schema.enum,
        schema.minLength
      ])
    )
      return true
    const scoped = nested || (depth > 0 && hasSchemaResourceId(schema))
    if (typeof schema.$ref === 'string') {
      const { $ref, ...siblings } = schema
      const target = resolveLocalPointer(root, $ref)
      if (scoped || !parseGeminiDefinitionReference($ref) || target === undefined) return true
      const referenceKey = decodeURIComponent($ref).replace(/~1/g, '/').replace(/~0/g, '~')
      if (references.has(referenceKey)) return 'recursive'
      const nextReferences = new Set(references).add(referenceKey)
      // The root identifier must not become a nested resource when the reference expands.
      delete siblings.$id
      delete (siblings as JSONSchema7 & { id?: string }).id
      const resolved = typeof target === 'boolean' ? target && siblings : { ...(target as JSONSchema7), ...siblings }
      return visit(resolved, nextReferences, depth + 1, scoped)
    }
    if (isEmptyGeminiObject(schema)) {
      return false
    }
    // Match the Google converter's schema paths, including its nullable-union filtering.
    for (const [key, child] of Object.entries(schema.properties ?? {})) {
      if (checkConversionBudget && consume(key)) return true
      const result = visit(child, references, depth + 1, scoped)
      if (result) return result
    }
    const children = [
      ...(schema.items ? (Array.isArray(schema.items) ? schema.items : [schema.items]) : []),
      ...(schema.allOf ?? []),
      ...(schema.anyOf?.filter((child) => typeof child !== 'object' || child.type !== 'null') ?? []),
      ...(schema.oneOf ?? [])
    ]
    for (const child of children) {
      const result = visit(child, references, depth + 1, scoped)
      if (result) return result
    }
    return false
  }
  const SINGLE_SCHEMA_KEYS = [
    'items',
    'additionalItems',
    'additionalProperties',
    'contains',
    'propertyNames',
    'not',
    'if',
    'then',
    'else',
    'unevaluatedItems',
    'unevaluatedProperties',
    'contentSchema'
  ] as const
  const SCHEMA_ARRAY_KEYS = ['allOf', 'anyOf', 'oneOf', 'prefixItems'] as const
  const SCHEMA_MAP_KEYS = ['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas'] as const

  const hasMalformedScopedRef = (start: unknown): boolean => {
    const seenClean = new WeakSet<object>()
    const seenMalformed = new WeakSet<object>()
    const stack: Array<{ node: unknown; malformedScope: boolean }> = [{ node: start, malformedScope: false }]

    while (stack.length > 0) {
      const { node, malformedScope } = stack.pop()!
      if (typeof node !== 'object' || node === null) continue
      const record = node as Record<string, unknown>
      const nextMalformed = malformedScope || (node !== root && hasMalformedSchemaResourceId(record))
      // Track clean and malformed scope visits separately so a clean visit cannot hide a scoped $ref.
      const seen = nextMalformed ? seenMalformed : seenClean
      if (seen.has(node)) continue
      seen.add(node)
      if (nextMalformed && typeof record.$ref === 'string') return true

      for (const key of SINGLE_SCHEMA_KEYS) {
        const value = record[key]
        if (Array.isArray(value)) {
          for (const item of value) {
            stack.push({ node: item, malformedScope: nextMalformed })
          }
        } else if (typeof value === 'object' && value !== null) {
          stack.push({ node: value, malformedScope: nextMalformed })
        }
      }
      for (const key of SCHEMA_ARRAY_KEYS) {
        const value = record[key]
        if (Array.isArray(value)) {
          for (const item of value) {
            stack.push({ node: item, malformedScope: nextMalformed })
          }
        }
      }
      for (const key of SCHEMA_MAP_KEYS) {
        const value = record[key]
        if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
          for (const child of Object.values(value)) {
            stack.push({ node: child, malformedScope: nextMalformed })
          }
        }
      }
      const dependencies = record.dependencies
      if (typeof dependencies === 'object' && dependencies !== null && !Array.isArray(dependencies)) {
        for (const value of Object.values(dependencies)) {
          if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
            stack.push({ node: value, malformedScope: nextMalformed })
          }
        }
      }
    }
    return false
  }
  const result = visit(root)
  // Valid scoped/external refs keep the SDK recursive fallback, but malformed ids scoping a $ref must still be omitted.
  return result === true || (result === 'recursive' && hasMalformedScopedRef(root))
}

function normalizeReachableGeminiAnyOf(root: JSONSchema7, toolName: string): JSONSchema7 {
  const referenceRoot = { ...root }
  const visited = new Set<string>()

  function visitDefinition(ref: string) {
    const definition = parseGeminiDefinitionReference(ref)
    if (!definition) return
    const { key, name } = definition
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
    if (schema.$ref === undefined && isEmptyGeminiObject(schema)) return schema
    if (typeof schema.$ref === 'string') visitDefinition(schema.$ref)

    const mapped = mapGeminiChildren(schema, visit)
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
  // @ai-sdk/google serializes the `true` schema as a typed boolean schema.
  if (items === true) return true
  if (typeof items !== 'object' || items === null || Array.isArray(items)) return false
  return typeof items.type === 'string' || (Array.isArray(items.type) && items.type.length > 0)
}

/** Gemini's Schema requires every array declaration to carry a typed items schema. */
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
    // Only unambiguous pointers into the root's directly traversed definitions qualify.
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

function normalizeToolSchemas(
  params: LanguageModelV3CallOptions,
  scope: RequestScope,
  droppedReferenceTools: string[]
): LanguageModelV3CallOptions {
  const tools = params.tools
  if (!tools) return params

  const isGeminiEndpoint =
    scope.endpointType === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT && scope.sdkConfig.providerId !== 'google-vertex-maas'
  // Partial scopes exist at runtime and may lack a resolvable model identity.
  const isChatGeminiModel =
    scope.endpointType === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS &&
    scope.model &&
    (scope.model.apiModelId || isUniqueModelId(scope.model.id)) &&
    isGeminiModel(scope.model)
  const isCherryInChatEndpoint =
    scope.endpointType === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS && scope.sdkConfig.providerId === 'cherryin-chat'
  const isResponsesEndpoint = scope.endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES
  const stripTopLevelKeywords =
    scope.endpointType === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS ||
    scope.endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES ||
    scope.endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES

  let changed = false
  const droppedTools: string[] = []
  const describedTools: string[] = []
  const unrepresentableRootTools: string[] = []
  const transformedTools: NonNullable<LanguageModelV3CallOptions['tools']> = []
  for (const tool of tools) {
    if (tool.type !== 'function') {
      transformedTools.push(tool)
      continue
    }
    const source = isGeminiEndpoint ? normalizeGeminiReferences(tool.inputSchema) : tool.inputSchema
    if (
      isGeminiEndpoint &&
      source.$ref &&
      hasUnsupportedGeminiReference(stripKeywords(source, GEMINI_UNSUPPORTED) as JSONSchema7, false)
    ) {
      changed = true
      droppedReferenceTools.push(tool.name)
      continue
    }
    let inputSchema: JSONSchema7Definition = stripTopLevelKeywords
      ? stripTopLevelObjectKeywords(source, {
          onUnrepresentable: () => {
            unrepresentableRootTools.push(tool.name)
          }
        })
      : normalizeRootObjectSchema(source)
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
        return isGeminiEndpoint ? expandTypeArrays(normalized) : normalizeChatGeminiConst(normalized)
      })
    }
    if (isGeminiEndpoint) {
      const schema = inputSchema as JSONSchema7
      const normalized = hasUnsupportedGeminiReference(schema, false)
        ? undefined
        : normalizeReachableGeminiAnyOf(schema, tool.name)
      if (!normalized) {
        changed = true
        droppedReferenceTools.push(tool.name)
        continue
      }
      let described = false
      inputSchema = mapSchemas(normalized, (node) => {
        const stripped = stripNonStringEnums(node)
        if (isGeminiCompatibleEnum(stripped)) return stripped
        described = true
        return describeEnum(stripped)
      })
      if (hasUnsupportedGeminiReference(inputSchema as JSONSchema7)) {
        changed = true
        droppedReferenceTools.push(tool.name)
        continue
      }
      if (described) describedTools.push(tool.name)
    }
    if (isChatGeminiModel) inputSchema = stripKeywords(inputSchema, CHAT_GEMINI_UNSUPPORTED)
    /**
     * @quirk responses-tool-strict-false: Explicitly inject strict: false for openai-responses function tools whose strict flag is undefined
     * @why OpenAI Responses and Azure OpenAI default omitted strict to true, forcing all optional built-in/MCP tool properties to become required
     * @revisit Re-evaluate only if OpenAI/Azure Responses APIs change default strict mode to false
     */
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
      providerId: scope.sdkConfig.providerId,
      toolNames: droppedTools
    })
  }
  if (describedTools.length > 0) {
    logger.warn('Moved Gemini-incompatible enum values into tool descriptions', {
      providerId: scope.sdkConfig.providerId,
      toolNames: describedTools
    })
  }
  if (unrepresentableRootTools.length > 0) {
    logger.warn('Collapsed unrepresentable top-level tool schema constraints to empty object schema', {
      providerId: scope.sdkConfig.providerId,
      toolNames: unrepresentableRootTools
    })
  }

  const toolChoice = params.toolChoice
  const resetToolChoice =
    droppedReferenceTools.length > 0 &&
    ((toolChoice?.type === 'tool' && droppedReferenceTools.includes(toolChoice.toolName)) ||
      (toolChoice?.type === 'required' && transformedTools.length === 0))
  return changed
    ? {
        ...params,
        tools: transformedTools,
        ...(resetToolChoice ? { toolChoice: { type: 'auto' as const } } : {})
      }
    : params
}

function skippedToolLabel(scope: RequestScope, name: string): string {
  const cherry = scope.registry.getByName(name)?.tool.metadata?.cherry
  const tool = isPlainRecord(cherry) ? cherry.tool : undefined
  if (!isPlainRecord(tool) || tool.type !== 'mcp' || typeof tool.name !== 'string' || !tool.name.trim()) {
    return name
  }
  return typeof tool.serverName === 'string' && tool.serverName.trim() ? `${tool.serverName} / ${tool.name}` : tool.name
}

function createToolSchemaCompatibilityMiddleware(scope: RequestScope): LanguageModelMiddleware {
  return {
    specificationVersion: 'v3',
    transformParams: async ({ params }) => {
      const droppedReferenceTools: string[] = []
      const normalized = normalizeToolSchemas(params, scope, droppedReferenceTools)
      if (droppedReferenceTools.length > 0) {
        logger.warn('Dropped tools with unsupported Gemini schema references', { toolNames: droppedReferenceTools })
        try {
          await application.get('NotificationService').publish(
            {
              eventKey: `gemini-schema:${scope.requestContext.requestId}:${droppedReferenceTools.join(',')}`,
              category: 'system',
              kind: 'tool-schema-warning',
              title: t('ai.tool_schema.skipped_title'),
              message: t('ai.tool_schema.skipped_message', {
                tools: droppedReferenceTools.map((name) => skippedToolLabel(scope, name)).join(', ')
              }),
              createdAt: Date.now()
            },
            { source: 'assistant' }
          )
        } catch (error) {
          logger.warn('Failed to publish tool schema warning', { error })
        }
      }
      return normalized
    }
  }
}

const createToolSchemaCompatibilityPlugin = (scope: RequestScope) =>
  definePlugin({
    name: 'tool-schema-compatibility',
    enforce: 'pre',
    configureContext: (context) => {
      context.middlewares = context.middlewares || []
      context.middlewares.push(createToolSchemaCompatibilityMiddleware(scope))
    }
  })

/** Drop provider-rejected JSON Schema keywords and unsafe Gemini array tools; opt Responses tools out of default strict mode. */
export const toolSchemaCompatibilityFeature: RequestFeature = {
  name: 'tool-schema-compatibility',
  contributeModelAdapters: (scope) => [createToolSchemaCompatibilityPlugin(scope)]
}
