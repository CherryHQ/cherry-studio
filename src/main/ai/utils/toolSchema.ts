import type { JSONSchema7, JSONSchema7Definition } from '@ai-sdk/provider'

export interface NormalizeRootObjectSchemaOptions {
  /**
   * Keep a root `$ref` intact so local JSON Schema validators (such as MCP's
   * `CfWorkerJsonSchemaValidator`) continue validating against the original reference.
   */
  preserveRootRef?: boolean
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function fallbackObjectSchema(node?: Record<string, unknown>): JSONSchema7 {
  const fallback: JSONSchema7 = { type: 'object', properties: {} }
  if (node && typeof node.description === 'string') {
    fallback.description = node.description
  }
  return fallback
}

function decodePointerSegment(segment: string): string {
  let decoded = segment
  try {
    decoded = decodeURIComponent(segment)
  } catch {
    decoded = segment
  }
  return decoded.replace(/~1/g, '/').replace(/~0/g, '~')
}

export function hasMalformedSchemaResourceId(schema: { $id?: unknown; id?: unknown }): boolean {
  const id = schema.$id || schema.id
  if (typeof id !== 'string' || id.length === 0) return false
  try {
    new URL(id, 'https://schema.invalid/')
    return false
  } catch {
    return true
  }
}

export function hasSchemaResourceId(schema: { $id?: unknown; id?: unknown }): boolean {
  const id = schema.$id || schema.id
  if (typeof id !== 'string' || id.length === 0) return false
  try {
    return new URL(id, 'https://schema.invalid/').hash.length <= 1
  } catch {
    // An unparseable id cannot prove document-relative pointers; keep its scope closed.
    return true
  }
}

export function resolveLocalPointer(root: unknown, ref: string, options?: { stopAtNestedResource?: boolean }): unknown {
  if (!ref.startsWith('#/')) return undefined
  const segments = ref.slice(2).split('/').map(decodePointerSegment)
  let current: unknown = root
  for (const segment of segments) {
    if (options?.stopAtNestedResource && current !== root && isPlainObject(current) && hasSchemaResourceId(current)) {
      return undefined
    }
    if (Array.isArray(current)) {
      const index = Number(segment)
      if (!Number.isInteger(index) || index < 0 || index >= current.length) return undefined
      current = current[index]
    } else if (isPlainObject(current) && Object.hasOwn(current, segment)) {
      current = current[segment]
    } else {
      return undefined
    }
  }
  return current
}

function hasObjectCompatibleType(type: unknown): boolean {
  if (type === undefined || type === null || type === 'object') return true
  return Array.isArray(type) && type.includes('object')
}

export function resolveRefTarget(
  node: Record<string, unknown>,
  root: Record<string, unknown>,
  visited: Set<string>
): { resolved: unknown; nextVisited: Set<string> } {
  const nextVisited = new Set(visited)
  const siblingLayers: Record<string, unknown>[] = []
  let current: unknown = node

  while (isPlainObject(current) && typeof current.$ref === 'string') {
    if (nextVisited.has(current.$ref)) return { resolved: undefined, nextVisited }
    nextVisited.add(current.$ref)
    const { $ref: ref, ...siblings } = current
    siblingLayers.push(siblings)
    current = resolveLocalPointer(root, ref)
  }

  if (current === true) {
    return { resolved: Object.assign({}, ...siblingLayers.reverse()), nextVisited }
  }
  if (!isPlainObject(current)) return { resolved: undefined, nextVisited }

  return {
    resolved: Object.assign({}, current, ...siblingLayers.reverse()),
    nextVisited
  }
}

function resolveRootRef(root: Record<string, unknown>): Record<string, unknown> | undefined {
  if (typeof root.$ref !== 'string') return root

  const visited = new Set<string>()
  const siblingLayers: Record<string, unknown>[] = []
  let current: unknown = root

  while (isPlainObject(current) && typeof current.$ref === 'string') {
    if (visited.has(current.$ref)) return undefined
    visited.add(current.$ref)
    const { $ref: ref, ...siblings } = current
    siblingLayers.push(siblings)
    current = resolveLocalPointer(root, ref)
  }

  if (current === true) {
    return Object.assign({}, ...siblingLayers.reverse())
  }
  if (!isPlainObject(current) || !hasObjectCompatibleType(current.type)) return undefined

  // Merge innermost-to-outermost so root siblings override defaults while keeping `$defs`/`definitions`.
  return Object.assign({}, current, ...siblingLayers.reverse())
}

function isObjectCompatibleSchema(
  node: unknown,
  root: Record<string, unknown>,
  visited: Set<string> = new Set()
): boolean {
  if (node === true) return true
  if (!isPlainObject(node)) return false

  if (typeof node.$ref === 'string') {
    const { resolved, nextVisited } = resolveRefTarget(node, root, visited)
    if (!isPlainObject(resolved)) return false
    return isObjectCompatibleSchema(resolved, root, nextVisited)
  }

  if (!hasObjectCompatibleType(node.type)) return false
  if (Array.isArray(node.allOf)) {
    if (node.allOf.length === 0 || !node.allOf.every((branch) => isObjectCompatibleSchema(branch, root, visited))) {
      return false
    }
  }
  if (Array.isArray(node.anyOf) && !node.anyOf.some((branch) => isObjectCompatibleSchema(branch, root, visited))) {
    return false
  }
  if (Array.isArray(node.oneOf) && !node.oneOf.some((branch) => isObjectCompatibleSchema(branch, root, visited))) {
    return false
  }
  return true
}

export interface StripTopLevelObjectKeywordsOptions {
  /** Called when a top-level keyword cannot be represented as an object schema and collapses to `{}`. */
  onUnrepresentable?: () => void
}

const TOP_LEVEL_DISALLOWED_OBJECT_KEYWORDS = ['oneOf', 'anyOf', 'allOf', 'enum', 'const', 'not'] as const
const TOP_LEVEL_DISALLOWED_OBJECT_KEYWORD_SET = new Set<string>(TOP_LEVEL_DISALLOWED_OBJECT_KEYWORDS)

function hasTopLevelDisallowedObjectKeyword(node: Record<string, unknown>): boolean {
  return TOP_LEVEL_DISALLOWED_OBJECT_KEYWORDS.some((keyword) => Object.hasOwn(node, keyword))
}

function safeJsonStringify(value: unknown): string | undefined {
  try {
    return JSON.stringify(value)
  } catch {
    return undefined
  }
}

function truncateConstraintSummary(text: string, maxLength = 500): string {
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text
}

function setEnumerableProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true
  })
}

function collectRequiredFields(
  node: Record<string, unknown>,
  root: Record<string, unknown>,
  seen: Set<string> = new Set()
): string[] {
  let target: Record<string, unknown> = node
  let nextSeen = seen
  if (typeof node.$ref === 'string') {
    const refResult = resolveRefTarget(node, root, seen)
    if (!isPlainObject(refResult.resolved)) return []
    target = refResult.resolved
    nextSeen = refResult.nextVisited
  }
  if (!isObjectCompatibleSchema(target, root, nextSeen)) return []

  const required = new Set<string>()
  if (Array.isArray(target.required)) {
    for (const key of target.required) {
      if (typeof key === 'string') required.add(key)
    }
  }

  if (Array.isArray(target.allOf)) {
    for (const branch of target.allOf) {
      if (!isPlainObject(branch)) continue
      for (const key of collectRequiredFields(branch, root, nextSeen)) {
        required.add(key)
      }
    }
  }

  for (const combinator of ['oneOf', 'anyOf'] as const) {
    const branches = target[combinator]
    if (!Array.isArray(branches)) continue
    const objectBranches = branches.filter((branch) => isObjectCompatibleSchema(branch, root, nextSeen))
    if (objectBranches.length === 0) continue

    const branchSets = objectBranches.map((branch) =>
      branch === true
        ? new Set<string>()
        : new Set(collectRequiredFields(branch as Record<string, unknown>, root, nextSeen))
    )
    const [first, ...rest] = branchSets
    for (const key of first) {
      if (rest.every((set) => set.has(key))) required.add(key)
    }
  }

  return [...required]
}

function allObjectBranchesDisallowAdditionalProperties(
  node: Record<string, unknown>,
  root: Record<string, unknown>,
  seen: Set<string> = new Set()
): boolean {
  let target: Record<string, unknown> = node
  let nextSeen = seen
  if (typeof node.$ref === 'string') {
    const refResult = resolveRefTarget(node, root, seen)
    if (!isPlainObject(refResult.resolved)) return false
    target = refResult.resolved
    nextSeen = refResult.nextVisited
  }
  if (!isObjectCompatibleSchema(target, root, nextSeen)) return true

  if (target.additionalProperties !== false) return false
  if (isPlainObject(target.patternProperties) && Object.keys(target.patternProperties).length > 0) return false

  for (const combinator of ['allOf', 'anyOf', 'oneOf'] as const) {
    const branches = target[combinator]
    if (!Array.isArray(branches)) continue
    for (const branch of branches) {
      if (branch === true) return false
      if (!isPlainObject(branch)) continue
      if (!allObjectBranchesDisallowAdditionalProperties(branch, root, nextSeen)) return false
    }
  }

  return true
}

type InferredKind = 'null' | 'boolean' | 'integer' | 'number' | 'string' | 'array' | 'object'

function inferValueKind(value: unknown): InferredKind | undefined {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'boolean') return 'boolean'
  if (typeof value === 'string') return 'string'
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number'
  if (isPlainObject(value)) return 'object'
  return undefined
}

function inferPropertySchemaFromValues(values: unknown[]): JSONSchema7 {
  const kinds = new Set<InferredKind>()
  for (const value of values) {
    const kind = inferValueKind(value)
    if (!kind) return {}
    kinds.add(kind)
  }
  if (kinds.has('integer') && kinds.has('number')) {
    kinds.delete('integer')
  }
  if (kinds.size !== 1) return {}

  const [kind] = kinds
  if (kind === 'string') {
    const unique = [...new Set(values as string[])]
    return { type: 'string', enum: unique }
  }
  if (kind === 'object') return { type: 'object', properties: {} }
  // OpenAI rejects `{ type: 'array' }` without an `items` schema.
  if (kind === 'array') return { type: 'array', items: {} }
  return { type: kind }
}

function inferPropertiesFromObjectValues(entries: Record<string, unknown>[]): Record<string, JSONSchema7Definition> {
  const valuesByKey = new Map<string, unknown[]>()
  for (const entry of entries) {
    for (const [key, value] of Object.entries(entry)) {
      const list = valuesByKey.get(key)
      if (list) list.push(value)
      else valuesByKey.set(key, [value])
    }
  }

  const properties: Record<string, JSONSchema7Definition> = {}
  for (const [key, values] of valuesByKey) {
    setEnumerableProperty(properties, key, inferPropertySchemaFromValues(values))
  }
  return properties
}

function describeOneOfVariants(branches: unknown[], root: Record<string, unknown>): string | undefined {
  const labels = new Set<string>()
  for (const branch of branches) {
    if (!isPlainObject(branch)) continue
    let target: Record<string, unknown> = branch
    let seen = new Set<string>()
    if (typeof branch.$ref === 'string') {
      const refResult = resolveRefTarget(branch, root, seen)
      if (!isPlainObject(refResult.resolved)) continue
      target = refResult.resolved
      seen = refResult.nextVisited
    }
    if (!isObjectCompatibleSchema(target, root, seen)) continue

    const requiredKeys = Array.isArray(target.required)
      ? target.required.filter((key): key is string => typeof key === 'string')
      : []
    const propertyKeys = isPlainObject(target.properties) ? Object.keys(target.properties) : []
    const label =
      requiredKeys.length > 0
        ? `(${requiredKeys.join(', ')})`
        : propertyKeys.length > 0
          ? `(${propertyKeys.join(', ')})`
          : typeof target.title === 'string' && target.title.trim()
            ? target.title.trim()
            : ''
    if (label) labels.add(label)
  }

  if (labels.size < 2) return undefined
  return `Provide parameters matching exactly one option: ${truncateConstraintSummary([...labels].join(' OR '), 300)}.`
}

/**
 * Strip provider-disallowed top-level keywords (`oneOf`, `anyOf`, `allOf`,
 * `enum`, `const`, `not`) from a function-tool root schema, hoisting object
 * branch properties and merged `required` constraints without mutating input.
 */
export function stripTopLevelObjectKeywords(
  schema: unknown,
  options: StripTopLevelObjectKeywordsOptions = {}
): JSONSchema7 {
  if (!isPlainObject(schema)) return fallbackObjectSchema()

  const resolved = resolveRootRef(schema)
  if (!resolved) return fallbackObjectSchema(schema)

  if (!hasTopLevelDisallowedObjectKeyword(resolved)) {
    return normalizeRootObjectSchema(resolved)
  }

  const hasCombinator = Array.isArray(resolved.oneOf) || Array.isArray(resolved.anyOf) || Array.isArray(resolved.allOf)
  if (!hasObjectCompatibleType(resolved.type) || !isObjectCompatibleSchema(resolved, resolved)) {
    options.onUnrepresentable?.()
    return fallbackObjectSchema(resolved)
  }

  let properties: Record<string, JSONSchema7Definition> = hasCombinator
    ? collectObjectProperties(resolved, resolved)
    : isPlainObject(resolved.properties)
      ? { ...(resolved.properties as Record<string, JSONSchema7Definition>) }
      : {}

  const hasEnum = Object.hasOwn(resolved, 'enum')
  const hasConst = Object.hasOwn(resolved, 'const')
  const enumValues = Array.isArray(resolved.enum) ? resolved.enum : undefined
  const enumObjects = enumValues?.filter(isPlainObject) ?? []
  const constObject = isPlainObject(resolved.const) ? resolved.const : undefined

  if (Object.keys(properties).length === 0) {
    if (hasEnum && enumValues && enumValues.length > 0 && enumObjects.length === enumValues.length) {
      properties = inferPropertiesFromObjectValues(enumObjects)
    } else if (hasConst && constObject) {
      properties = inferPropertiesFromObjectValues([constObject])
    } else if (!hasCombinator && ((hasEnum && enumObjects.length === 0) || (hasConst && !constObject))) {
      options.onUnrepresentable?.()
      return fallbackObjectSchema(resolved)
    }
  }

  const output: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(resolved)) {
    if (TOP_LEVEL_DISALLOWED_OBJECT_KEYWORD_SET.has(key)) continue
    setEnumerableProperty(output, key, value)
  }
  output.type = 'object'
  output.properties = properties

  if (hasCombinator) {
    const mergedRequired = collectRequiredFields(resolved, resolved)
    if (mergedRequired.length > 0) output.required = mergedRequired
    else delete output.required

    if (resolved.additionalProperties === false && !allObjectBranchesDisallowAdditionalProperties(resolved, resolved)) {
      delete output.additionalProperties
    }
  }

  const notes: string[] = []
  if (typeof resolved.description === 'string' && resolved.description.trim()) {
    notes.push(resolved.description.trim())
  }
  if (Array.isArray(resolved.oneOf)) {
    const variantHint = describeOneOfVariants(resolved.oneOf, resolved)
    if (variantHint) notes.push(variantHint)
  }
  if (hasEnum && resolved.enum !== undefined) {
    const serialized = safeJsonStringify(resolved.enum)
    if (serialized) notes.push(`Allowed input values (JSON): ${truncateConstraintSummary(serialized)}.`)
  }
  if (hasConst && resolved.const !== undefined) {
    const serialized = safeJsonStringify(resolved.const)
    if (serialized) notes.push(`Required input value (JSON): ${truncateConstraintSummary(serialized)}.`)
  }
  if (Object.hasOwn(resolved, 'not') && resolved.not !== undefined) {
    const serialized = safeJsonStringify(resolved.not)
    if (serialized) notes.push(`Disallowed input schema constraint (JSON): ${truncateConstraintSummary(serialized)}.`)
  }
  if (notes.length > 0) {
    output.description = notes.join(' ')
  }

  return output
}

function collectObjectProperties(
  node: Record<string, unknown>,
  root: Record<string, unknown>
): Record<string, JSONSchema7Definition> {
  const collected = new Map<string, JSONSchema7Definition[]>()

  const visit = (current: unknown, seen: Set<string>): void => {
    if (!isPlainObject(current)) return
    let target: Record<string, unknown> = current
    let nextSeen = seen
    if (typeof current.$ref === 'string') {
      const refResult = resolveRefTarget(current, root, seen)
      if (!isPlainObject(refResult.resolved)) return
      target = refResult.resolved
      nextSeen = refResult.nextVisited
    }
    if (!isObjectCompatibleSchema(target, root, nextSeen)) return

    if (isPlainObject(target.properties)) {
      for (const [key, propSchema] of Object.entries(target.properties)) {
        const list = collected.get(key)
        if (list) list.push(propSchema as JSONSchema7Definition)
        else collected.set(key, [propSchema as JSONSchema7Definition])
      }
    }

    for (const combinator of ['allOf', 'anyOf', 'oneOf'] as const) {
      const branches = target[combinator]
      if (!Array.isArray(branches)) continue
      for (const branch of branches) {
        visit(branch, nextSeen)
      }
    }
  }

  visit(node, new Set())

  const properties: Record<string, JSONSchema7Definition> = {}
  for (const [key, variants] of collected) {
    const deduped = new Map<string, JSONSchema7Definition>()
    for (const variant of variants) {
      const signature = JSON.stringify(variant)
      if (!deduped.has(signature)) deduped.set(signature, variant)
    }
    const unique = [...deduped.values()]
    setEnumerableProperty(properties, key, unique.length === 1 ? unique[0] : { anyOf: unique })
  }
  return properties
}

/**
 * Normalize a tool's root JSON Schema so upstream providers always receive an
 * `object`-typed root schema with a `properties` map.
 *
 * Explicit `type: 'object'` schemas that already own `properties` (and have no
 * root `$ref`) are returned by reference without copying.
 */
export function normalizeRootObjectSchema(
  schema: unknown,
  options: NormalizeRootObjectSchemaOptions = {}
): JSONSchema7 {
  if (!isPlainObject(schema)) return fallbackObjectSchema()
  if (options.preserveRootRef && typeof schema.$ref === 'string') {
    return schema
  }

  const resolved = resolveRootRef(schema)
  if (!resolved) return fallbackObjectSchema(schema)

  const hasProperties = Object.hasOwn(resolved, 'properties')
  if (resolved.type === 'object') {
    return hasProperties ? resolved : { ...resolved, properties: {} }
  }

  if (!hasObjectCompatibleType(resolved.type) || !isObjectCompatibleSchema(resolved, resolved)) {
    return fallbackObjectSchema(resolved)
  }

  const hasCombinator = Array.isArray(resolved.anyOf) || Array.isArray(resolved.oneOf) || Array.isArray(resolved.allOf)
  const properties = hasProperties
    ? resolved.properties
    : hasCombinator
      ? collectObjectProperties(resolved, resolved)
      : {}

  return {
    ...resolved,
    type: 'object',
    properties: properties as JSONSchema7['properties']
  }
}

const SCHEMA_MAPS = new Set([
  'properties',
  'patternProperties',
  '$defs',
  'definitions',
  'dependentSchemas',
  'dependencies'
])
const SCHEMA_LISTS = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems'])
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
const HEX_DIGITS_PATTERN = /^[0-9a-fA-F]+$/

function hasUnpairedSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1
        continue
      }
      return true
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

function hasNonPortableRegexEscape(pattern: string): boolean {
  for (let i = 0; i < pattern.length; i += 1) {
    if (pattern[i] !== '\\') continue
    const next = pattern[i + 1]
    if (next === undefined) return true
    // Rust regex / RE2 JSON Schema validators reject JS `\uXXXX` escapes and surrogate code points.
    if (next === 'u') return true
    if (next === 'x' && pattern[i + 2] === '{') {
      const end = pattern.indexOf('}', i + 3)
      if (end === -1) return true
      const hex = pattern.slice(i + 3, end)
      if (!HEX_DIGITS_PATTERN.test(hex)) return true
      const codePoint = Number.parseInt(hex, 16)
      if ((codePoint >= 0xd800 && codePoint <= 0xdfff) || codePoint > 0x10ffff) {
        return true
      }
    }
    i += 1
  }
  return false
}

/**
 * Returns true when a JSON Schema `pattern` is syntactically valid and portable
 * across strict UTF-8 regex validators (Rust `regex` / RE2 / ECMA-262).
 */
export function isPortableSchemaPattern(pattern: unknown): boolean {
  if (typeof pattern !== 'string') return false
  if (hasUnpairedSurrogate(pattern) || hasNonPortableRegexEscape(pattern)) return false
  try {
    new RegExp(pattern)
    return true
  } catch {
    return false
  }
}

function stripPatternsFromMap(map: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = { ...map }
  let changed = false
  for (const [key, entry] of Object.entries(map)) {
    const next = stripIncompatibleSchemaPatterns(entry)
    result[key] = next
    if (next !== entry) changed = true
  }
  return changed ? result : map
}

function stripPatternsFromList(list: unknown[]): unknown[] {
  let changed = false
  const result = list.map((entry) => {
    const next = stripIncompatibleSchemaPatterns(entry)
    if (next !== entry) changed = true
    return next
  })
  return changed ? result : list
}

/**
 * Recursively removes non-portable or invalid `pattern` keywords from schema-bearing
 * positions without mutating the input or stripping object properties named `pattern`.
 * Returns the original reference when nothing changes.
 */
export function stripIncompatibleSchemaPatterns<T>(schema: T): T {
  if (!isPlainObject(schema)) return schema

  const result: Record<string, unknown> = { ...schema }
  let changed = false
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'pattern' && !isPortableSchemaPattern(value)) {
      delete result[key]
      changed = true
      continue
    }
    let next = value
    if (SCHEMA_MAPS.has(key) && isPlainObject(value)) {
      next = stripPatternsFromMap(value)
    } else if (SCHEMA_LISTS.has(key) && Array.isArray(value)) {
      next = stripPatternsFromList(value)
    } else if (SCHEMA_VALUES.has(key)) {
      next = Array.isArray(value) ? stripPatternsFromList(value) : stripIncompatibleSchemaPatterns(value)
    }
    result[key] = next
    if (next !== value) changed = true
  }

  return (changed ? result : schema) as T
}
