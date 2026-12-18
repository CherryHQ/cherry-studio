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

export function hasSchemaResourceId(schema: { $id?: unknown; id?: unknown }): boolean {
  const id = schema.$id || schema.id
  return typeof id === 'string' && id.length > 0 && new URL(id, 'https://schema.invalid/').hash.length <= 1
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

const SCHEMA_MAPS = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas'])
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
  const result: Record<string, unknown> = {}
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

  const result: Record<string, unknown> = {}
  let changed = false
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'pattern' && !isPortableSchemaPattern(value)) {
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

/** Count JSON containers from one, tracking only ancestors so shared branches count independently. */
export function measureJsonContainerDepth(value: unknown): number {
  const ancestors = new WeakSet<object>()
  function visit(node: unknown): number {
    if (!Array.isArray(node) && !isPlainObject(node)) return 0
    if (ancestors.has(node)) return Infinity
    ancestors.add(node)
    let depth = 0
    for (const child of Object.values(node)) depth = Math.max(depth, visit(child))
    ancestors.delete(node)
    return depth + 1
  }
  return visit(value)
}

function simplifiedType(node: Record<string, unknown>): string {
  const type = Array.isArray(node.type) ? node.type.find((t) => t !== 'null') : node.type
  if (typeof type === 'string') return type
  if (node.items) return 'array'
  if (node.properties || node.additionalProperties !== undefined || node.$ref) return 'object'
  const branches = node.anyOf ?? node.oneOf ?? node.allOf
  if (Array.isArray(branches) && branches.some((branch) => branch?.type === 'object' || branch?.properties))
    return 'object'
  return 'string'
}

function pruneDefinitions(root: Record<string, unknown>) {
  const { definitions, $defs, ...body } = root
  if (!definitions && !$defs) return
  const used = new Set<string>()
  function visit(value: unknown) {
    if (!value || typeof value !== 'object') return
    if (isPlainObject(value) && typeof value.$ref === 'string') {
      const match = /^#\/(definitions|\$defs)\/([^/]+)/.exec(value.$ref)
      if (match) {
        const key = match[1] + '/' + decodePointerSegment(match[2])
        if (!used.has(key)) {
          used.add(key)
          visit(resolveLocalPointer(root, match[0]))
        }
      }
    }
    for (const child of Object.values(value)) visit(child)
  }
  visit(body)
  for (const key of ['definitions', '$defs']) {
    const map = root[key]
    if (!isPlainObject(map)) continue
    const retained = Object.entries(map).filter(([name]) => used.has(key + '/' + name))
    if (retained.length) root[key] = Object.fromEntries(retained)
    else delete root[key]
  }
}

function isArraySchema(node: unknown): boolean {
  return (
    isPlainObject(node) &&
    (node.type === 'array' || (Array.isArray(node.type) && node.type.includes('array')) || node.items !== undefined)
  )
}

/** Relax only the outbound schema after a provider rejects its nesting depth. */
export function boundToolSchemaDepth(
  schema: JSONSchema7,
  maxDepth: number
): { schema: JSONSchema7; collapsed: boolean } {
  if (measureJsonContainerDepth(schema) <= maxDepth) return { schema, collapsed: false }
  const ancestors = new WeakSet<object>()
  const references: Record<string, unknown>[] = []
  const unsafe = new Set<object>()
  function containsUnsafeArray(value: unknown): boolean {
    return !!value && typeof value === 'object' && (unsafe.has(value) || Object.values(value).some(containsUnsafeArray))
  }

  function fold(node: unknown, remaining: number): unknown {
    if (!isPlainObject(node)) return node
    if (ancestors.has(node)) {
      const leaf = { type: simplifiedType(node) }
      if (leaf.type === 'array') unsafe.add(leaf)
      return leaf
    }
    ancestors.add(node)
    const result: Record<string, unknown> = { ...node }
    if (typeof node.$ref === 'string' && node.$ref.startsWith('#/')) references.push(result)
    const hints: string[] = []
    for (const [key, value] of Object.entries(node)) {
      if (!value || typeof value !== 'object') continue
      // Fold the containing object when an array property has no room for typed items.
      const foldParent = key === 'properties' && remaining === 3 && Object.values(value).some(isArraySchema)
      if (!foldParent && remaining >= 3 && SCHEMA_MAPS.has(key) && isPlainObject(value)) {
        result[key] = Object.fromEntries(
          Object.entries(value).map(([name, child]) => [name, fold(child, remaining - 2)])
        )
      } else if (remaining >= 3 && Array.isArray(value) && (SCHEMA_LISTS.has(key) || key === 'items')) {
        result[key] = value.map((child) => fold(child, remaining - 2))
      } else if (remaining >= 2 && SCHEMA_VALUES.has(key) && isPlainObject(value)) {
        result[key] = fold(value, remaining - 1)
      } else if (foldParent || measureJsonContainerDepth(value) >= remaining) {
        delete result[key]
        if (key === 'properties' || key === 'additionalProperties') {
          result.type = 'object'
          if (key === 'properties') hints.push('Fields: ' + Object.keys(value).slice(0, 12).join(', '))
        } else if (key === 'items') {
          result.type = 'array'
          const type = simplifiedType(Array.isArray(value) ? (value[0] ?? {}) : value)
          if (remaining >= 2 && type !== 'array') result.items = { type }
        } else if (key === 'enum' && Array.isArray(value)) {
          hints.push('Allowed values: ' + value.filter((v) => v === null || typeof v !== 'object').join(', '))
        } else if (key === 'type' || SCHEMA_LISTS.has(key)) {
          result.type = simplifiedType(node)
          if (key === 'type' && Array.isArray(value) && value.includes('null')) hints.push('Nullable.')
        }
      }
    }
    if ((node.properties && !result.properties) || (node.patternProperties && !result.patternProperties)) {
      for (const key of [
        'required',
        'additionalProperties',
        'unevaluatedProperties',
        'dependentRequired',
        'dependencies',
        'dependentSchemas',
        'propertyNames'
      ])
        delete result[key]
    } else if (node.additionalProperties && result.additionalProperties === undefined) {
      delete result.unevaluatedProperties
    }
    if (isArraySchema(result) && (remaining < 2 || !isPlainObject(result.items))) unsafe.add(result)
    if (hints.length) result.description = [node.description, ...hints].filter(Boolean).join(' ')
    ancestors.delete(node)
    return result
  }
  const bounded = fold(schema, maxDepth) as Record<string, unknown>
  // Folding a parent can remove a local pointer's target while leaving the reference itself shallow.
  for (const node of references) {
    const ref = node.$ref as string
    if (resolveLocalPointer(bounded, ref) !== undefined) continue
    const original = resolveLocalPointer(schema, ref)
    if (typeof original === 'boolean') {
      delete node.$ref
      continue
    }
    if (!isPlainObject(original)) continue
    if (isArraySchema(original) && !node.items) unsafe.add(node)
    delete node.$ref
    node.type ??= simplifiedType(original)
    if (typeof original.description === 'string') node.description ??= original.description
  }
  pruneDefinitions(bounded)
  // Unused definitions may contain arrays that never reach the provider.
  if (unsafe.size && containsUnsafeArray(bounded)) return { schema, collapsed: false }
  return { schema: bounded, collapsed: true }
}
