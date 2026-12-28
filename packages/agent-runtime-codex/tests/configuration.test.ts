import { describe, expect, it } from 'vitest'

import { describeCodexModel } from '../src/configuration'

describe('describeCodexModel', () => {
  it('maps known reasoning effort values to labels', () => {
    expect(
      describeCodexModel({
        id: 'model',
        displayName: 'Model',
        supportedReasoningEfforts: [{ reasoningEffort: 'high' }],
        defaultReasoningEffort: 'high'
      }).effort
    ).toEqual({
      options: [{ value: 'high', name: 'High' }],
      defaultValue: 'high'
    })
  })

  it('keeps advertised effort names when they match inherited object properties', () => {
    const model = describeCodexModel({
      id: 'model',
      displayName: 'Model',
      supportedReasoningEfforts: [{ reasoningEffort: 'constructor' }, { reasoningEffort: 'toString' }],
      defaultReasoningEffort: 'constructor'
    })

    expect(model.effort).toEqual({
      options: [
        { value: 'constructor', name: 'constructor' },
        { value: 'toString', name: 'toString' }
      ],
      defaultValue: 'constructor'
    })
  })
})
