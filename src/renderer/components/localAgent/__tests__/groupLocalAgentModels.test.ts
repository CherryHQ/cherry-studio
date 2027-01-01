import { describe, expect, it } from 'vitest'

import { groupLocalAgentModels } from '../groupLocalAgentModels'

const models = [
  {
    id: 'gateway-model:dashscope::qwen3',
    name: 'Qwen3',
    group: '千问 AI 平台',
    source: 'gateway',
    providerId: 'dashscope',
    apiModelId: 'qwen3'
  },
  {
    id: 'gateway-model:openai::gpt-4o',
    name: 'GPT-4o',
    group: 'OpenAI',
    source: 'gateway',
    providerId: 'openai',
    apiModelId: 'gpt-4o'
  },
  { id: 'native-model', name: 'Native model', source: 'native' }
]

function entryKeys(search: string) {
  return groupLocalAgentModels(models as never, {
    officialLabel: 'Official',
    ungroupedLabel: 'Other',
    search,
    value: undefined
  }).flatMap((group) => group.entries.map((entry) => entry.key))
}

describe('groupLocalAgentModels provider aliases', () => {
  it('finds gateway provider models by curated aliases', () => {
    expect(entryKeys('阿里云百炼')).toEqual(['model:gateway-model:dashscope::qwen3'])
    expect(entryKeys('Kimi')).toEqual([])
  })

  it('keeps native models and handle missing providerId without aliases', () => {
    expect(entryKeys('')).toEqual(
      expect.arrayContaining(['model:native-model', 'model:gateway-model:dashscope::qwen3'])
    )
    expect(entryKeys('阿里云百炼')).not.toContain('model:native-model')
  })
})
