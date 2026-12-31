/**
 * Cycle-safe structural equality matching Node's `isDeepStrictEqual` semantics for
 * JSON, prompt messages, Dates, URLs, RegExps, and TypedArray/DataView buffers.
 */
export function deepEqual(a: unknown, b: unknown, seen = new WeakMap<object, WeakSet<object>>()): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) return false

  let compared = seen.get(a)
  if (compared?.has(b)) return true
  if (!compared) {
    compared = new WeakSet<object>()
    seen.set(a, compared)
  }
  compared.add(b)

  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i], seen)) return false
    }
    return true
  }

  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && Object.is(a.getTime(), b.getTime())
  }

  if (a instanceof RegExp || b instanceof RegExp) {
    return (
      a instanceof RegExp &&
      b instanceof RegExp &&
      a.source === b.source &&
      a.flags === b.flags &&
      a.lastIndex === b.lastIndex
    )
  }

  if (a instanceof URL || b instanceof URL) {
    return a instanceof URL && b instanceof URL && a.href === b.href
  }

  if (ArrayBuffer.isView(a) || ArrayBuffer.isView(b)) {
    if (!ArrayBuffer.isView(a) || !ArrayBuffer.isView(b)) return false
    if (a.constructor !== b.constructor || a.byteLength !== b.byteLength) return false
    const left = new Uint8Array(a.buffer, a.byteOffset, a.byteLength)
    const right = new Uint8Array(b.buffer, b.byteOffset, b.byteLength)
    for (let i = 0; i < left.length; i++) {
      if (left[i] !== right[i]) return false
    }
    return true
  }

  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false

  const aObj = a as Record<string, unknown>
  const bObj = b as Record<string, unknown>
  const aKeys = Object.keys(aObj)
  const bKeys = Object.keys(bObj)
  if (aKeys.length !== bKeys.length) return false

  for (const key of aKeys) {
    if (!Object.hasOwn(bObj, key) || !deepEqual(aObj[key], bObj[key], seen)) return false
  }
  return true
}
