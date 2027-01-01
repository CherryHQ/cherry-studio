import { describe, expect, it } from 'vitest'

import { getProviderSearchAliases } from '../providerAliases'

describe('providerAliases', () => {
  it('resolves curated aliases by provider id', () => {
    expect(getProviderSearchAliases('dashscope')).toEqual(
      expect.arrayContaining([
        '阿里云百炼',
        '阿里雲百煉',
        'Bailian',
        'Model Studio',
        'DashScope',
        '灵积',
        '通义千问',
        '千问云',
        'Qwen',
        'Qwen AI Platform',
        'Tongyi',
        'Lingji'
      ])
    )
    expect(getProviderSearchAliases('silicon')).toEqual(
      expect.arrayContaining(['SiliconFlow', 'SiliconCloud', '硅基流动'])
    )
    expect(getProviderSearchAliases('moonshot')).toEqual(expect.arrayContaining(['Kimi', 'Moonshot AI', '月之暗面']))
    expect(getProviderSearchAliases('anthropic')).toContain('Claude')
    expect(getProviderSearchAliases('tokenhub')).toEqual(expect.arrayContaining(['腾讯云', 'Tencent Cloud']))
    expect(getProviderSearchAliases('deepseek')).toContain('深度求索')
    expect(getProviderSearchAliases('mimo')).toEqual(expect.arrayContaining(['小米', '小米大模型']))
    expect(getProviderSearchAliases('modelscope')).toEqual(expect.arrayContaining(['魔搭', '魔搭社区']))
    expect(getProviderSearchAliases('minimax-global')).toEqual(
      expect.arrayContaining(['MiniMax 海外版', 'MiniMax Global'])
    )
    expect(getProviderSearchAliases('grok-cli')).toEqual(['xAI'])
  })

  it('keeps qwencloud and qwen-token-plan aliases scoped', () => {
    const qwencloud = getProviderSearchAliases('qwencloud')
    expect(qwencloud).toEqual(expect.arrayContaining(['通义千问', '通義千問', '通义', '通義']))
    expect(qwencloud).not.toContain('阿里云百炼')
    expect(qwencloud).not.toContain('千问云')

    const tokenPlan = getProviderSearchAliases('qwen-token-plan')
    expect(tokenPlan).toEqual(expect.arrayContaining(['阿里云百炼', '百炼', 'Bailian', '通义千问', '千问', '通義千問']))
    expect(tokenPlan).not.toContain('千问云')
    expect(tokenPlan).not.toContain('千问AI平台')
  })

  it('merges id and presetProviderId aliases with stable dedupe for derived instances', () => {
    const derived = getProviderSearchAliases({ id: 'dashscope-work', presetProviderId: 'dashscope' })
    expect(derived).toEqual(getProviderSearchAliases('dashscope'))

    const inherited = getProviderSearchAliases({ id: 'qwen-token-plan', presetProviderId: 'qwencloud' })
    expect(inherited.filter((alias) => alias === '通义千问')).toHaveLength(1)
    expect(inherited).toContain('阿里云百炼')
    expect(getProviderSearchAliases({ id: 'unknown', presetProviderId: 'dashscope' })).toEqual(
      getProviderSearchAliases('dashscope')
    )
  })

  it('is safe for prototype keys and unknown ids', () => {
    expect(getProviderSearchAliases('')).toEqual([])
    expect(getProviderSearchAliases('unknown')).toEqual([])
    expect(getProviderSearchAliases('__proto__')).toEqual([])
    expect(getProviderSearchAliases('constructor')).toEqual([])
    expect(getProviderSearchAliases({ id: '__proto__', presetProviderId: 'constructor' })).toEqual([])
    expect(getProviderSearchAliases({ id: 'custom', presetProviderId: '__proto__' })).toEqual([])
  })
})
