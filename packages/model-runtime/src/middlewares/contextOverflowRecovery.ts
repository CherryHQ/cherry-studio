import type { LanguageModelV3Prompt, LanguageModelV3StreamPart, LanguageModelV3StreamResult } from '@ai-sdk/provider'
import type { LanguageModelMiddleware } from 'ai'

export interface OverflowRecoveryOptions {
  readonly compact: (prompt: LanguageModelV3Prompt, signal?: AbortSignal) => Promise<LanguageModelV3Prompt | undefined>
  readonly isOverflowError: (error: unknown) => boolean
}

function deepEqual(a: unknown, b: unknown, seen = new WeakMap<object, WeakSet<object>>()): boolean {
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

async function inspectStream(
  result: LanguageModelV3StreamResult,
  isOverflowError: (error: unknown) => boolean
): Promise<LanguageModelV3StreamResult> {
  const reader = result.stream.getReader()
  const buffered: LanguageModelV3StreamPart[] = []
  try {
    while (true) {
      const next = await reader.read()
      if (next.done) break
      if (next.value.type === 'error' && isOverflowError(next.value.error)) {
        await reader.cancel().catch(() => {})
        throw next.value.error
      }
      buffered.push(next.value)
      if (next.value.type !== 'stream-start' && next.value.type !== 'response-metadata') break
    }
  } catch (error) {
    reader.releaseLock()
    throw error
  }
  return {
    ...result,
    stream: new ReadableStream({
      async pull(controller) {
        if (buffered.length) {
          controller.enqueue(buffered.shift()!)
          return
        }
        try {
          const next = await reader.read()
          if (next.done) {
            reader.releaseLock()
            controller.close()
          } else {
            controller.enqueue(next.value)
          }
        } catch (error) {
          reader.releaseLock()
          controller.error(error)
        }
      },
      async cancel(reason) {
        await reader.cancel(reason)
        reader.releaseLock()
      }
    })
  }
}

export function createOverflowRecoveryMiddleware({
  compact,
  isOverflowError
}: OverflowRecoveryOptions): LanguageModelMiddleware {
  let cache: { original: LanguageModelV3Prompt; compacted: LanguageModelV3Prompt } | undefined
  const applyCache = (prompt: LanguageModelV3Prompt): LanguageModelV3Prompt => {
    if (!cache || prompt.length < cache.original.length) return prompt
    if (!cache.original.every((message, index) => deepEqual(message, prompt[index]))) return prompt
    return [...cache.compacted, ...prompt.slice(cache.original.length)]
  }
  return {
    specificationVersion: 'v3',
    wrapStream: async ({ doStream, model, params }) => {
      const prompt = applyCache(params.prompt)
      try {
        return await inspectStream(
          await (prompt === params.prompt ? doStream() : model.doStream({ ...params, prompt })),
          isOverflowError
        )
      } catch (error) {
        if (!isOverflowError(error)) throw error
        params.abortSignal?.throwIfAborted()
        let compacted: LanguageModelV3Prompt | undefined
        try {
          compacted = await compact(prompt, params.abortSignal)
        } catch {
          params.abortSignal?.throwIfAborted()
          throw error
        }
        if (!compacted) throw error
        params.abortSignal?.throwIfAborted()
        const result = await inspectStream(await model.doStream({ ...params, prompt: compacted }), isOverflowError)
        cache = { original: params.prompt, compacted }
        return result
      }
    },
    wrapGenerate: async ({ doGenerate, model, params }) => {
      const prompt = applyCache(params.prompt)
      try {
        return await (prompt === params.prompt ? doGenerate() : model.doGenerate({ ...params, prompt }))
      } catch (error) {
        if (!isOverflowError(error)) throw error
        params.abortSignal?.throwIfAborted()
        let compacted: LanguageModelV3Prompt | undefined
        try {
          compacted = await compact(prompt, params.abortSignal)
        } catch {
          params.abortSignal?.throwIfAborted()
          throw error
        }
        if (!compacted) throw error
        params.abortSignal?.throwIfAborted()
        const result = await model.doGenerate({ ...params, prompt: compacted })
        cache = { original: params.prompt, compacted }
        return result
      }
    }
  }
}
