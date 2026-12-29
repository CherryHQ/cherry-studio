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
    properties[key] = unique.length === 1 ? unique[0] : { anyOf: unique }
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
const TUPLE_SCHEMA_VALUES = new Set([...SCHEMA_VALUES, 'unevaluatedItems', 'unevaluatedProperties', 'contentSchema'])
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

function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true })
}

function canonicalSchemaKey(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalSchemaKey).join(',')}]`
  }
  if (isPlainObject(value)) {
    const entries = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalSchemaKey(value[key])}`)
    return `{${entries.join(',')}}`
  }
  return JSON.stringify(value)
}

function tightenMaxItems(node: Record<string, unknown>, bound: number): void {
  if (typeof node.maxItems === 'number') {
    node.maxItems = Math.min(node.maxItems, bound)
  } else if (node.maxItems === undefined) {
    node.maxItems = bound
  }
}

function collapseTupleArrayItems(node: Record<string, unknown>): void {
  const tupleItems = node.items as unknown[]
  const additionalItems = node.additionalItems
  // `additionalItems` only applies to array-form `items` and is invalid once collapsed.
  delete node.additionalItems

  let firstFalseIndex: number | undefined
  let hasOpenSchema = false
  const candidates: Record<string, unknown>[] = []
  for (let i = 0; i < tupleItems.length; i += 1) {
    const entry = tupleItems[i]
    if (entry === false) {
      firstFalseIndex = i
      break
    }
    if (entry === true) {
      hasOpenSchema = true
    } else if (isPlainObject(entry)) {
      if (Object.keys(entry).length === 0) hasOpenSchema = true
      else candidates.push(entry)
    }
  }

  if (firstFalseIndex !== undefined) {
    tightenMaxItems(node, firstFalseIndex)
  } else if (additionalItems === false) {
    tightenMaxItems(node, tupleItems.length)
  } else if (additionalItems === true) {
    hasOpenSchema = true
  } else if (isPlainObject(additionalItems)) {
    if (Object.keys(additionalItems).length === 0) hasOpenSchema = true
    else candidates.push(additionalItems)
  }

  if (hasOpenSchema || candidates.length === 0) {
    node.items = {}
  } else {
    const deduped = new Map<string, Record<string, unknown>>()
    for (const candidate of candidates) {
      const key = canonicalSchemaKey(candidate)
      if (!deduped.has(key)) deduped.set(key, candidate)
    }
    const unique = [...deduped.values()]
    node.items = unique.length === 1 ? unique[0] : { anyOf: unique }
  }
}

type TupleFrame =
  | { kind: 'schema'; node: Record<string, unknown>; visited: boolean }
  | { kind: 'map'; map: Record<string, unknown>; visited: boolean }
  | { kind: 'list'; list: unknown[]; visited: boolean }

/**
 * Normalizes draft-07 tuple `items` schema arrays into a single schema (`T` or `{ anyOf: [...] }`)
 * accepted by JSON Schema Draft 2020-12 validators without mutating the input.
 * Uses an explicit stack so deeply nested `unevaluatedProperties` chains cannot overflow.
 * Returns the original reference when nothing changes.
 */
export function normalizeTupleArrayItems<T>(schema: T): T {
  if (!isPlainObject(schema)) return schema

  const results = new WeakMap<object, unknown>()
  const stack: TupleFrame[] = [{ kind: 'schema', node: schema, visited: false }]

  while (stack.length > 0) {
    const frame = stack.pop()!
    if (frame.kind === 'schema') {
      const { node, visited } = frame
      if (!visited) {
        stack.push({ kind: 'schema', node, visited: true })
        for (const [key, value] of Object.entries(node)) {
          if (SCHEMA_MAPS.has(key) && isPlainObject(value)) {
            stack.push({ kind: 'map', map: value, visited: false })
          } else if (SCHEMA_LISTS.has(key) && Array.isArray(value)) {
            stack.push({ kind: 'list', list: value, visited: false })
          } else if (TUPLE_SCHEMA_VALUES.has(key)) {
            if (Array.isArray(value)) stack.push({ kind: 'list', list: value, visited: false })
            else if (isPlainObject(value)) stack.push({ kind: 'schema', node: value, visited: false })
          }
        }
      } else {
        let changed = false
        const nextNode: Record<string, unknown> = {}
        for (const [key, value] of Object.entries(node)) {
          const isChild =
            (SCHEMA_MAPS.has(key) && isPlainObject(value)) ||
            (SCHEMA_LISTS.has(key) && Array.isArray(value)) ||
            (TUPLE_SCHEMA_VALUES.has(key) && (Array.isArray(value) || isPlainObject(value)))
          const next = isChild ? (results.get(value) ?? value) : value
          setOwnProperty(nextNode, key, next)
          if (next !== value) changed = true
        }
        if (Array.isArray(nextNode.items)) {
          changed = true
          collapseTupleArrayItems(nextNode)
        }
        results.set(node, changed ? nextNode : node)
      }
    } else if (frame.kind === 'map') {
      const { map, visited } = frame
      if (!visited) {
        stack.push({ kind: 'map', map, visited: true })
        for (const entry of Object.values(map)) {
          if (isPlainObject(entry)) stack.push({ kind: 'schema', node: entry, visited: false })
        }
      } else {
        let changed = false
        const nextMap: Record<string, unknown> = {}
        for (const [key, entry] of Object.entries(map)) {
          const next = isPlainObject(entry) ? (results.get(entry) ?? entry) : entry
          setOwnProperty(nextMap, key, next)
          if (next !== entry) changed = true
        }
        results.set(map, changed ? nextMap : map)
      }
    } else {
      const { list, visited } = frame
      if (!visited) {
        stack.push({ kind: 'list', list, visited: true })
        for (const entry of list) {
          if (isPlainObject(entry)) stack.push({ kind: 'schema', node: entry, visited: false })
        }
      } else {
        let changed = false
        const nextList = list.map((entry) => {
          const next = isPlainObject(entry) ? (results.get(entry) ?? entry) : entry
          if (next !== entry) changed = true
          return next
        })
        results.set(list, changed ? nextList : list)
      }
    }
  }

  return (results.get(schema) ?? schema) as T
}
