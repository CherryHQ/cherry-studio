import { describe, expect, it } from 'vitest'

import { createLegacyIntentFilter } from '../../src/behavior/orchestration/toolIntent'

const filter = createLegacyIntentFilter()

const bash: { name: string; parameters: object; prepareArguments?: (args: unknown) => unknown } = {
  name: 'bash',
  parameters: {
    type: 'object',
    properties: { command: { type: 'string' } },
    required: ['command'],
    additionalProperties: false
  }
}

describe('legacy intent compatibility', () => {
  it('leaves schemas that cannot take a property alone', () => {
    const array = { parameters: { type: 'array', items: { type: 'string' } } }
    const untyped = { parameters: { anyOf: [{ type: 'object' }] } }
    expect(filter(array)).toBe(array)
    expect(filter(untyped)).toBe(untyped)
  })

  it('leaves a tool that declares intent itself, and passes its intent through', () => {
    const own = {
      parameters: { type: 'object', properties: { intent: { type: 'number' } } },
      prepareArguments: (args: unknown) => args
    }
    expect(filter(own)).toBe(own)
  })

  it('removes intent before the tool’s own repair runs, without touching the model’s call', () => {
    const seen: unknown[] = []
    const edit = {
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
      prepareArguments: (args: { path: string }) => {
        seen.push(args)
        return { ...args, path: args.path.trim() }
      }
    }
    const call = { path: ' a.ts ', intent: 'fix the import order' }
    const prepared = filter(edit).prepareArguments(call)
    expect(seen).toEqual([{ path: ' a.ts ' }])
    expect(prepared).toEqual({ path: 'a.ts' })
    expect(call).toEqual({ path: ' a.ts ', intent: 'fix the import order' })
  })

  it('removes intent for a tool without its own repair, including a null one', () => {
    const prepare = filter(bash).prepareArguments!
    expect(prepare({ command: 'ls', intent: 'see what the build produced' })).toEqual({ command: 'ls' })
    expect(prepare({ command: 'ls', intent: null })).toEqual({ command: 'ls' })
  })

  it('returns arguments without intent as they came', () => {
    const args = { command: 'ls' }
    expect(filter(bash).prepareArguments!(args)).toBe(args)
  })

  it('returns the same wrapper for the same tool', () => {
    expect(filter(bash)).toBe(filter(bash))
  })
})
