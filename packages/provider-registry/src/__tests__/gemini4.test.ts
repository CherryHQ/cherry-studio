import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { matchWireDialect } from '../patterns/reasoning-families'
import { REASONING_FAMILY_RULES } from '../patterns/reasoning-families.gen'
import { inferReasoningControls, inferReasoningMembership } from '../patterns/reasoning-heuristics'
import { isServerToolModelEligible } from '../patterns/serverToolModelEligibility'
import { ModelListSchema } from '../schemas/model'

const catalog = ModelListSchema.parse(JSON.parse(readFileSync(join(__dirname, '../../data/models.json'), 'utf8')))

describe('Gemini 4 Argon', () => {
  it('exposes the documented limits and always-on, level-based reasoning', () => {
    const model = catalog.models.find((entry) => entry.id === 'gemini-4-argon')!
    expect(model).toMatchObject({
      name: 'Gemini 4 Argon',
      contextWindow: 1_048_576,
      maxOutputTokens: 1_048_576,
      inputModalities: ['text', 'image', 'audio', 'video'],
      outputModalities: ['text'],
      reasoning: {
        wireDialect: 'effort',
        controls: [{ kind: 'effort', values: ['low', 'medium', 'high'], default: 'medium' }],
        defaultEffort: 'medium'
      },
      parameterSupport: {
        temperature: { supported: false },
        topP: { supported: false },
        topK: { supported: false }
      }
    })
    expect(model.capabilities).toEqual(expect.arrayContaining(['reasoning', 'function-call', 'file-input']))
    expect(model.capabilities).not.toEqual(expect.arrayContaining(['image-generation']))
    expect(model.capabilities).not.toEqual(expect.arrayContaining(['audio-generation']))
  })

  it.each(['gemini-4-argon', 'google/gemini-4-argon', 'models/gemini-4-argon'])(
    'recognizes %s on custom providers without a thinking-budget fallback',
    (id) => {
      expect(inferReasoningMembership(id)).toBe(true)
      expect(inferReasoningControls(id)).toEqual([{ kind: 'effort', values: ['low', 'medium', 'high'] }])
    }
  )
})

describe('Gemini 4 Hydrogen', () => {
  it('exposes the documented limits and always-on, level-based reasoning', () => {
    const model = catalog.models.find((entry) => entry.id === 'gemini-4-hydrogen')!
    expect(model).toMatchObject({
      name: 'Gemini 4 Hydrogen',
      contextWindow: 1_048_576,
      maxOutputTokens: 1_048_576,
      inputModalities: ['text', 'image', 'audio', 'video'],
      outputModalities: ['text'],
      reasoning: {
        wireDialect: 'effort',
        controls: [{ kind: 'effort', values: ['low', 'medium', 'high', 'xhigh'], default: 'high' }],
        defaultEffort: 'high'
      },
      parameterSupport: {
        temperature: { supported: false },
        topP: { supported: false },
        topK: { supported: false }
      }
    })
    expect(model.capabilities).toEqual(expect.arrayContaining(['reasoning', 'function-call', 'file-input']))
    expect(model.capabilities).not.toEqual(expect.arrayContaining(['image-generation']))
    expect(model.capabilities).not.toEqual(expect.arrayContaining(['audio-generation']))
  })

  it.each(['gemini-4-hydrogen', 'google/gemini-4-hydrogen', 'models/gemini-4-hydrogen'])(
    'recognizes %s on custom providers without a thinking-budget fallback',
    (id) => {
      expect(inferReasoningMembership(id)).toBe(true)
      expect(inferReasoningControls(id)).toEqual([{ kind: 'effort', values: ['low', 'medium', 'high', 'xhigh'] }])
    }
  )
})

describe('Gemini 4 Carbon', () => {
  it('exposes the documented limits and always-on, level-based reasoning', () => {
    const model = catalog.models.find((entry) => entry.id === 'gemini-4-carbon')!
    expect(model).toMatchObject({
      name: 'Gemini 4 Carbon',
      contextWindow: 1_048_576,
      maxOutputTokens: 1_048_576,
      inputModalities: ['text', 'image', 'audio', 'video'],
      outputModalities: ['text'],
      reasoning: {
        wireDialect: 'effort',
        controls: [{ kind: 'effort', values: ['low', 'medium', 'high'], default: 'medium' }],
        defaultEffort: 'medium'
      },
      parameterSupport: {
        temperature: { supported: false },
        topP: { supported: false },
        topK: { supported: false }
      }
    })
    expect(model.capabilities).toEqual(expect.arrayContaining(['reasoning', 'function-call', 'file-input']))
    expect(model.capabilities).not.toEqual(expect.arrayContaining(['image-generation']))
    expect(model.capabilities).not.toEqual(expect.arrayContaining(['audio-generation']))
  })

  it.each(['gemini-4-carbon', 'google/gemini-4-carbon', 'models/gemini-4-carbon'])(
    'recognizes %s on custom providers without a thinking-budget fallback',
    (id) => {
      expect(inferReasoningMembership(id)).toBe(true)
      expect(inferReasoningControls(id)).toEqual([{ kind: 'effort', values: ['low', 'medium', 'high'] }])
    }
  )
})

describe('Gemini 4 Neon', () => {
  it('exposes the documented limits and always-on, level-based reasoning', () => {
    const model = catalog.models.find((entry) => entry.id === 'gemini-4-neon')!
    expect(model).toMatchObject({
      name: 'Gemini 4 Neon',
      contextWindow: 1_048_576,
      maxOutputTokens: 1_048_576,
      inputModalities: ['text', 'image', 'audio', 'video'],
      outputModalities: ['text'],
      reasoning: {
        wireDialect: 'effort',
        controls: [{ kind: 'effort', values: ['low', 'medium', 'high', 'xhigh'], default: 'high' }],
        defaultEffort: 'high'
      },
      parameterSupport: {
        temperature: { supported: false },
        topP: { supported: false },
        topK: { supported: false }
      }
    })
    expect(model.capabilities).toEqual(expect.arrayContaining(['reasoning', 'function-call', 'file-input']))
    expect(model.capabilities).not.toEqual(expect.arrayContaining(['image-generation']))
    expect(model.capabilities).not.toEqual(expect.arrayContaining(['audio-generation']))
  })

  it.each(['gemini-4-neon', 'google/gemini-4-neon', 'models/gemini-4-neon'])(
    'recognizes %s on custom providers without a thinking-budget fallback',
    (id) => {
      expect(inferReasoningMembership(id)).toBe(true)
      expect(inferReasoningControls(id)).toEqual([{ kind: 'effort', values: ['low', 'medium', 'high', 'xhigh'] }])
    }
  )
})

describe('Gemini Helium', () => {
  it('exposes multimodal input, text output, and the baseline thinking levels', () => {
    expect(catalog.models.find((entry) => entry.id === 'gemini-helium')).toMatchObject({
      name: 'Gemini Helium',
      contextWindow: 1_048_576,
      maxOutputTokens: 65_536,
      inputModalities: ['text', 'image', 'audio', 'video'],
      outputModalities: ['text'],
      capabilities: expect.arrayContaining(['reasoning', 'function-call', 'structured-output', 'file-input']),
      reasoning: {
        wireDialect: 'effort',
        controls: [{ kind: 'effort', values: ['minimal', 'low', 'medium', 'high'], default: 'high' }],
        defaultEffort: 'high'
      }
    })
  })

  it.each([
    'gemini-helium',
    'google/gemini-helium',
    'models/gemini-helium',
    'gemini-4-helium',
    'google/gemini-4-helium',
    'models/gemini-4-helium'
  ])('recognizes %s on custom providers without inferring a thinking budget', (id) => {
    expect(inferReasoningMembership(id)).toBe(true)
    expect(inferReasoningControls(id)).toEqual([{ kind: 'effort', values: ['minimal', 'low', 'medium', 'high'] }])
    expect(matchWireDialect(id, REASONING_FAMILY_RULES)).toBe('effort')
  })
})

describe('Gemini 4 native search eligibility', () => {
  it.each([
    'gemini-4-argon',
    'gemini-4-hydrogen',
    'gemini-4-neon',
    'gemini-4-carbon',
    'gemini-helium',
    'gemini-4-helium'
  ])('enables web search and URL context for %s on the Gemini provider', (id) => {
    expect(isServerToolModelEligible(id, 'gemini', 'web-search')).toBe(true)
    expect(isServerToolModelEligible(id, 'gemini', 'url-context')).toBe(true)
  })
})
