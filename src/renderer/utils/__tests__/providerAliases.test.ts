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
    expect(qwencloud).not.toContain('百炼')
    expect(qwencloud).not.toContain('千问云')

    const tokenPlan = getProviderSearchAliases('qwen-token-plan')
    expect(tokenPlan).toEqual(expect.arrayContaining(['阿里云百炼', '百炼', 'Bailian', '通义千问', '千问', '通義千問']))
    expect(tokenPlan).not.toContain('千问云')
    expect(tokenPlan).not.toContain('千问AI平台')
  })

  it('merges id and presetProviderId aliases with stable dedupe for derived instances', () => {
    const derived = getProviderSearchAliases({ id: 'dashscope-work', presetProviderId: 'dashscope' })
    expect(derived).toEqual(getProviderSearchAliases('dashscope'))

    expect(getProviderSearchAliases({ id: 'qwen-token-plan', presetProviderId: 'qwencloud' })).toEqual(
      getProviderSearchAliases('qwen-token-plan')
    )
    expect(getProviderSearchAliases({ id: 'unknown', presetProviderId: 'dashscope' })).toEqual(
      getProviderSearchAliases('dashscope')
    )
  })

  it('keeps distinct curated provider variants authoritative over preset inheritance', () => {
    const miniGlobal = getProviderSearchAliases({ id: 'minimax-global', presetProviderId: 'minimax' })
    expect(miniGlobal).toEqual(getProviderSearchAliases('minimax-global'))
    expect(miniGlobal).not.toContain('MiniMax CN')
    expect(miniGlobal).not.toContain('MiniMax 国内版')

    const zai = getProviderSearchAliases({ id: 'zai', presetProviderId: 'zhipu' })
    expect(zai).toEqual(getProviderSearchAliases('zai'))
    expect(zai).not.toContain('BigModel')
    expect(zai).not.toContain('智谱AI')
    expect(zai).not.toContain('ZhiPu')

    expect(getProviderSearchAliases({ id: 'moonshot-global', presetProviderId: 'moonshot' })).toEqual(
      getProviderSearchAliases('moonshot-global')
    )
    expect(getProviderSearchAliases({ id: 'mini-work', presetProviderId: 'minimax-global' })).toEqual(
      getProviderSearchAliases('minimax-global')
    )
  })

  it('exposes documented aliases for every curated provider group', () => {
    const expected: Record<string, readonly string[]> = {
      dashscope: ['阿里云百炼', '灵积', 'Bailian', 'Qwen AI Platform'],
      qwencloud: ['通义千问', '通義千問'],
      'qwen-token-plan': ['阿里云百炼', '百炼', '通义千问', 'Bailian'],
      silicon: ['SiliconFlow', 'SiliconCloud', '硅基流动'],
      moonshot: ['Kimi', 'Moonshot AI', '月之暗面'],
      'moonshot-global': ['Kimi', 'Moonshot AI', '月之暗面', '月之暗面海外版'],
      zhipu: ['智谱', '智谱AI', 'BigModel', 'GLM', 'ZhiPu'],
      zai: ['智谱', '智谱国际版', 'Zhipu', 'GLM'],
      doubao: ['豆包', '火山引擎', '火山方舟', 'Volcengine'],
      'baidu-cloud': ['百度云', '百度智能云', '千帆', '千帆大模型平台', 'Qianfan', '文心一言', 'ERNIE'],
      tokenhub: ['腾讯云', 'Tencent Cloud'],
      mimo: ['小米', '小米大模型', 'Xiaomi MiMo'],
      modelscope: ['魔搭', '魔搭社区'],
      longcat: ['龙猫', '美团', 'Meituan', 'LongCat AI'],
      deepseek: ['深度求索'],
      minimax: ['MiniMax CN', 'MiniMax 国内版'],
      'minimax-global': ['MiniMax 海外版', 'MiniMax Global'],
      anthropic: ['Claude'],
      openai: ['ChatGPT', 'GPT'],
      gemini: ['Google', '谷歌', 'Google Gemini'],
      vertexai: ['Google Cloud', 'GCP', '谷歌云'],
      'azure-openai': ['Microsoft', '微软', 'Microsoft Azure'],
      'aws-bedrock': ['Amazon', '亚马逊'],
      grok: ['xAI'],
      'grok-cli': ['xAI'],
      mistral: ['Mistral AI'],
      together: ['Together AI'],
      fireworks: ['Fireworks AI'],
      jina: ['Jina AI'],
      nvidia: ['英伟达', 'NVIDIA NIM'],
      xirang: ['天翼云', '息壤', 'CTyun'],
      qiniu: ['七牛', '七牛云'],
      lanyun: ['蓝耘', '蓝耘科技'],
      stepfun: ['阶跃', '阶跃星辰'],
      ppio: ['派欧云', 'PPIO 派欧云'],
      baichuan: ['百川', '百川智能', 'Baichuan AI']
    }
    for (const [id, aliases] of Object.entries(expected)) {
      expect(getProviderSearchAliases(id), id).toEqual(expect.arrayContaining([...aliases]))
    }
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
