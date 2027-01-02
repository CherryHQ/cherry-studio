import type { Provider } from '@shared/data/types/provider'
import type { SystemProviderId } from '@shared/utils/systemProviderId'

type ProviderSearchAliasId = SystemProviderId | 'claude-code' | 'openai-codex' | 'grok-cli'

const PROVIDER_SEARCH_ALIASES = {
  dashscope: [
    '阿里云百炼',
    '阿里雲百煉',
    '阿里百炼',
    '阿里百煉',
    '百炼',
    '百煉',
    '大模型服务平台百炼',
    '大模型服務平台百煉',
    '阿里云',
    '阿里雲',
    '通义千问',
    '通義千問',
    '通义',
    '通義',
    '灵积',
    '靈積',
    '千问云',
    '千問雲',
    '千问AI平台',
    '千問AI平台',
    'Bailian',
    'Alibaba Cloud',
    'Aliyun',
    'Model Studio',
    'ModelStudio',
    'DashScope',
    'Qwen',
    'Qianwen',
    'Qwen AI Platform',
    'Qianwen AI Platform',
    'Tongyi',
    'Tongyi Qianwen',
    'Lingji'
  ],
  qwencloud: ['通义千问', '通義千問', '通义', '通義'],
  'qwen-token-plan': [
    '通义千问',
    '通義千問',
    '通义',
    '通義',
    '千问',
    '千問',
    '阿里云百炼',
    '阿里雲百煉',
    '百炼',
    '百煉',
    'Bailian'
  ],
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
} as const satisfies Partial<Record<ProviderSearchAliasId, readonly string[]>>

function hasCuratedAliases(id: string | undefined): id is ProviderSearchAliasId {
  return Boolean(id && Object.hasOwn(PROVIDER_SEARCH_ALIASES, id))
}

function aliasesForId(id: string | undefined): readonly string[] {
  if (!hasCuratedAliases(id)) return []
  return PROVIDER_SEARCH_ALIASES[id] ?? []
}

export function getProviderSearchAliases(
  source: string | Pick<Provider, 'id' | 'presetProviderId'>
): readonly string[] {
  // Curated provider ids own their alias list; only derived ids inherit preset aliases.
  const ids =
    typeof source === 'string'
      ? [source]
      : hasCuratedAliases(source.id)
        ? [source.id]
        : [source.id, source.presetProviderId]
  const seen = new Set<string>()
  const aliases: string[] = []

  for (const id of ids) {
    for (const alias of aliasesForId(id)) {
      if (seen.has(alias)) continue
      seen.add(alias)
      aliases.push(alias)
    }
  }

  return aliases
}
