/**
 * Builtin (preset) miniapp definitions
 *
 * Single source of truth for all built-in miniApps.
 * Both renderer (UI display) and main process (DB merge logic) import from here.
 */
import type { MiniAppRegion } from '@shared/data/types/miniApp'
import type { LocalizedText } from '@shared/types/miniAppManifest'

export interface MiniAppPreset {
  id: string
  name: string
  nameKey?: string
  supportedRegions?: ('CN' | 'Global')[]
  logo?: string
  url: string
  regionalUrls?: Partial<Record<MiniAppRegion, string>>
  bordered?: boolean
  background?: string
  style?: { padding?: number }
}

export const PRESETS_MINI_APPS: MiniAppPreset[] = [
  {
    id: 'radeon-cloud',
    name: 'AMD GPU Cloud',
    url: 'https://developer.amd.com.cn/radeon/',
    logo: 'radeon-cloud',
    bordered: true,
    supportedRegions: ['CN', 'Global']
  },
  {
    id: 'openai',
    name: 'ChatGPT',
    url: 'https://chatgpt.com/',
    logo: 'openai',
    bordered: true,
    supportedRegions: ['Global']
  },
  {
    id: 'gemini',
    name: 'Gemini',
    url: 'https://gemini.google.com/',
    logo: 'gemini',
    bordered: true,
    supportedRegions: ['Global']
  },
  {
    id: 'silicon',
    name: 'SiliconFlow',
    url: 'https://cloud.siliconflow.cn/playground/chat',
    logo: 'silicon',
    supportedRegions: ['CN', 'Global']
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    url: 'https://chat.deepseek.com/',
    logo: 'deepseek',
    supportedRegions: ['CN', 'Global']
  },
  {
    id: 'yi',
    name: 'Wanzhi',
    nameKey: 'miniApps.wanzhi',
    url: 'https://www.wanzhi.com/',
    logo: 'zeroone',
    bordered: true,
    supportedRegions: ['CN']
  },
  {
    id: 'zhipu',
    name: 'ChatGLM',
    nameKey: 'miniApps.chatglm',
    url: 'https://chatglm.cn/main/alltoolsdetail',
    logo: 'zhipu',
    bordered: true,
    supportedRegions: ['CN']
  },
  {
    id: 'moonshot',
    name: 'Kimi',
    url: 'https://www.kimi.com/',
    logo: 'Moonshot',
    supportedRegions: ['CN', 'Global']
  },
  {
    id: 'baichuan',
    name: 'Baichuan',
    nameKey: 'miniApps.baichuan',
    url: 'https://ying.baichuan-ai.com/chat',
    logo: 'baichuan',
    supportedRegions: ['CN']
  },
  {
    id: 'dashscope',
    name: 'Qwen',
    nameKey: 'miniApps.qwen',
    url: 'https://www.qianwen.com',
    logo: 'qianwen',
    supportedRegions: ['CN']
  },
  {
    id: 'stepfun',
    name: 'StepFun AI',
    nameKey: 'miniApps.stepfun',
    url: 'https://chat.stepfun.com/',
    logo: 'step',
    bordered: true,
    supportedRegions: ['CN']
  },
  {
    id: 'doubao',
    name: 'Doubao',
    nameKey: 'miniApps.doubao',
    url: 'https://www.doubao.com/chat/',
    logo: 'doubao',
    supportedRegions: ['CN']
  },
  {
    id: 'cici',
    name: 'Dola',
    url: 'https://www.cici.com/chat/',
    logo: 'bytedance',
    supportedRegions: ['Global']
  },
  {
    id: 'hailuo',
    name: 'Hailuo',
    nameKey: 'miniApps.hailuo',
    url: 'https://hailuoai.com/',
    logo: 'hailuo',
    bordered: true,
    supportedRegions: ['CN']
  },
  {
    id: 'minimax-agent',
    name: 'MiniMax Code',
    nameKey: 'miniApps.minimax-agent',
    url: 'https://agent.minimaxi.com/',
    logo: 'minimax-agent-cn',
    bordered: true,
    supportedRegions: ['CN']
  },
  {
    id: 'minimax-agent-global',
    name: 'MiniMax Code',
    nameKey: 'miniApps.minimax-global',
    url: 'https://agent.minimax.io/',
    logo: 'minimax',
    bordered: true,
    supportedRegions: ['Global']
  },
  {
    id: 'ima',
    name: 'ima',
    nameKey: 'miniApps.ima',
    url: 'https://ima.qq.com/',
    logo: 'ima',
    bordered: true,
    supportedRegions: ['CN']
  },
  {
    id: 'groq',
    name: 'Groq',
    url: 'https://chat.groq.com/',
    logo: 'groq',
    supportedRegions: ['Global']
  },
  {
    id: 'anthropic',
    name: 'Claude',
    url: 'https://claude.ai/',
    logo: 'claude',
    supportedRegions: ['Global']
  },
  {
    id: 'google',
    name: 'Google',
    url: 'https://google.com/',
    logo: 'google',
    bordered: true,
    style: {
      padding: 5
    },
    supportedRegions: ['Global']
  },
  {
    id: 'baidu-ai-chat',
    name: 'Wenxin',
    nameKey: 'miniApps.wenxin',
    logo: 'wenxin',
    url: 'https://yiyan.baidu.com/',
    supportedRegions: ['CN', 'Global']
  },
  {
    id: 'tencent-yuanbao',
    name: 'Tencent Yuanbao',
    nameKey: 'miniApps.tencent-yuanbao',
    logo: 'yuanbao',
    url: 'https://yuanbao.tencent.com/chat',
    bordered: true,
    supportedRegions: ['CN', 'Global']
  },
  {
    id: 'sensetime-chat',
    name: 'Sensechat',
    nameKey: 'miniApps.sensechat',
    logo: 'sensetime',
    url: 'https://chat.sensetime.com/wb/chat',
    bordered: true,
    supportedRegions: ['CN']
  },
  {
    id: 'spark-desk',
    nameKey: 'miniApps.spark-desk',
    name: 'iFlytek Spark',
    logo: 'xinghuo',
    url: 'https://xinghuo.xfyun.cn/desk',
    supportedRegions: ['CN']
  },
  {
    id: 'metaso',
    name: 'Metaso',
    nameKey: 'miniApps.metaso',
    logo: 'metaso',
    url: 'https://metaso.cn/',
    supportedRegions: ['CN', 'Global']
  },
  {
    id: 'poe',
    name: 'Poe',
    logo: 'poe',
    url: 'https://poe.com',
    supportedRegions: ['Global']
  },
  {
    id: 'perplexity',
    name: 'Perplexity',
    logo: 'perplexity',
    url: 'https://www.perplexity.ai/',
    supportedRegions: ['Global']
  },
  {
    id: 'devv',
    name: 'DEVV_',
    logo: 'devv',
    url: 'https://devv.ai/',
    supportedRegions: ['CN', 'Global']
  },
  {
    id: 'tiangong-ai',
    name: 'Tiangong AI',
    nameKey: 'miniApps.tiangong-ai',
    logo: 'tng',
    url: 'https://www.tiangong.cn/',
    bordered: true,
    supportedRegions: ['CN']
  },
  {
    id: 'Felo',
    name: 'Felo',
    logo: 'felo',
    url: 'https://felo.ai/',
    bordered: true,
    supportedRegions: ['Global']
  },
  {
    id: 'duckduckgo',
    name: 'DuckDuckGo',
    logo: 'duck',
    url: 'https://duck.ai',
    supportedRegions: ['Global']
  },
  {
    id: 'bolt',
    name: 'bolt',
    logo: 'bolt',
    url: 'https://bolt.new/',
    bordered: true,
    supportedRegions: ['Global']
  },
  {
    id: 'nm',
    name: 'Nami AI',
    nameKey: 'miniApps.nami-ai',
    logo: 'namiai',
    url: 'https://bot.n.cn/',
    bordered: true,
    supportedRegions: ['CN']
  },
  {
    id: 'thinkany',
    name: 'ThinkAny',
    logo: 'thinkany',
    url: 'https://thinkany.ai/',
    bordered: true,
    style: {
      padding: 5
    },
    supportedRegions: ['CN', 'Global']
  },
  {
    id: 'github-copilot',
    name: 'GitHub Copilot',
    logo: 'githubcopilot',
    url: 'https://github.com/copilot',
    supportedRegions: ['Global']
  },
  {
    id: 'genspark',
    name: 'Genspark',
    logo: 'genspark',
    url: 'https://www.genspark.ai/',
    supportedRegions: ['Global']
  },
  {
    id: 'grok',
    name: 'Grok',
    logo: 'grok',
    url: 'https://grok.com',
    bordered: true,
    supportedRegions: ['Global']
  },
  {
    id: 'grok-x',
    name: 'Grok / X',
    logo: 'twitter',
    url: 'https://x.com/i/grok',
    bordered: true,
    supportedRegions: ['Global']
  },
  {
    id: 'qwenlm',
    name: 'QwenChat',
    logo: 'qwen',
    url: 'https://chat.qwen.ai',
    supportedRegions: ['Global']
  },
  {
    id: 'flowith',
    name: 'Flowith',
    logo: 'flowith',
    url: 'https://www.flowith.io/',
    bordered: true,
    supportedRegions: ['Global']
  },
  {
    id: '3mintop',
    name: '3MinTop',
    logo: 'mintop3',
    url: 'https://3min.top',
    bordered: false,
    supportedRegions: ['CN', 'Global']
  },
  {
    id: 'aistudio',
    name: 'AI Studio',
    logo: 'aistudio',
    url: 'https://aistudio.google.com/',
    supportedRegions: ['Global']
  },
  {
    id: 'xiaoyi',
    name: 'Xiaoyi',
    nameKey: 'miniApps.xiaoyi',
    logo: 'xiaoyi',
    url: 'https://xiaoyi.huawei.com/chat/',
    bordered: true,
    supportedRegions: ['CN']
  },
  {
    id: 'notebooklm',
    name: 'Gemini Notebook',
    logo: 'notebooklm',
    url: 'https://notebooklm.google.com/',
    supportedRegions: ['Global']
  },
  {
    id: 'coze',
    name: 'Coze',
    logo: 'coze',
    url: 'https://www.coze.com/space',
    bordered: true,
    supportedRegions: ['Global']
  },
  {
    id: 'dify',
    name: 'Dify',
    logo: 'dify',
    url: 'https://cloud.dify.ai/apps',
    bordered: true,
    style: {
      padding: 5
    },
    supportedRegions: ['Global']
  },
  {
    id: 'wpslingxi',
    name: 'WPS AI',
    nameKey: 'miniApps.wps-copilot',
    logo: 'lingxi',
    url: 'https://copilot.wps.cn/',
    bordered: true,
    supportedRegions: ['CN']
  },
  {
    id: 'lechat',
    name: 'Mistral AI',
    logo: 'mistral',
    url: 'https://chat.mistral.ai/chat',
    bordered: true,
    supportedRegions: ['Global']
  },
  {
    id: 'abacus',
    name: 'Abacus',
    logo: 'abacus',
    url: 'https://apps.abacus.ai/chatllm',
    bordered: true,
    supportedRegions: ['Global']
  },
  {
    id: 'lambdachat',
    name: 'Lambda Chat',
    logo: 'lambda',
    url: 'https://lambda.ai/',
    bordered: true,
    supportedRegions: ['Global']
  },
  {
    id: 'monica',
    name: 'Monica',
    logo: 'monica',
    url: 'https://monica.im/home/',
    bordered: true,
    supportedRegions: ['Global']
  },
  {
    id: 'you',
    name: 'You',
    logo: 'you',
    url: 'https://you.com/',
    supportedRegions: ['Global']
  },
  {
    id: 'zhihu',
    name: 'Zhihu Zhida',
    nameKey: 'miniApps.zhihu',
    logo: 'zhida',
    url: 'https://zhida.zhihu.com/',
    bordered: true,
    supportedRegions: ['CN']
  },
  {
    id: 'dangbei',
    name: 'Dangbei AI',
    nameKey: 'miniApps.dangbei',
    logo: 'dangbei',
    url: 'https://ai.dangbei.com/',
    bordered: true,
    supportedRegions: ['CN', 'Global']
  },
  {
    id: `zai`,
    name: `Z.ai`,
    logo: 'zai',
    url: `https://chat.z.ai/`,
    bordered: true,
    supportedRegions: ['Global']
  },
  {
    id: 'n8n',
    name: 'n8n',
    logo: 'n8n',
    url: 'https://app.n8n.cloud/',
    bordered: true,
    style: {
      padding: 5
    },
    supportedRegions: ['Global']
  },
  {
    id: 'longcat',
    name: 'LongCat',
    logo: 'longcat',
    url: 'https://longcat.chat/',
    bordered: true,
    supportedRegions: ['CN', 'Global']
  },
  {
    id: 'ling',
    name: 'Ant Ling',
    nameKey: 'miniApps.ant-ling',
    url: 'https://ling.tbox.cn/chat',
    logo: 'ling',
    bordered: true,
    style: {
      padding: 6
    },
    supportedRegions: ['CN', 'Global']
  },
  {
    id: 'huggingchat',
    name: 'HuggingChat',
    url: 'https://huggingface.co/chat/',
    logo: 'huggingface',
    bordered: true,
    style: {
      padding: 6
    },
    supportedRegions: ['Global']
  },
  {
    id: 'jimeng',
    name: 'Jimeng AI',
    nameKey: 'miniApps.jimeng',
    url: 'https://jimeng.jianying.com/',
    logo: 'jimeng',
    bordered: true,
    supportedRegions: ['CN']
  },
  {
    id: 'kling',
    name: 'Kling AI',
    nameKey: 'miniApps.kling',
    url: 'https://app.klingai.com/',
    regionalUrls: { Global: 'https://kling.ai/app/' },
    logo: 'kling',
    bordered: true,
    supportedRegions: ['CN', 'Global']
  },
  {
    id: 'coze-cn',
    name: 'Coze (China)',
    nameKey: 'miniApps.coze-cn',
    url: 'https://www.coze.cn/',
    logo: 'coze-cn',
    bordered: true,
    supportedRegions: ['CN']
  },
  {
    id: 'miaoda',
    name: 'Miaoda',
    nameKey: 'miniApps.miaoda',
    url: 'https://www.miaoda.cn/',
    logo: 'miaoda',
    bordered: true,
    supportedRegions: ['CN']
  },
  {
    id: 'tingwu',
    name: 'Tongyi Tingwu',
    nameKey: 'miniApps.tingwu',
    url: 'https://tingwu.aliyun.com/',
    logo: 'tingwu',
    bordered: true,
    supportedRegions: ['CN']
  },
  {
    id: 'ant-afu',
    name: 'Ant Afu',
    nameKey: 'miniApps.ant-afu',
    url: 'https://chat.antafu.com/',
    logo: 'ant-afu',
    bordered: true,
    supportedRegions: ['CN']
  },
  {
    id: 'gamma',
    name: 'Gamma',
    url: 'https://gamma.app/',
    logo: 'gamma',
    bordered: true,
    supportedRegions: ['Global']
  },
  {
    id: 'canva',
    name: 'Canva',
    url: 'https://www.canva.com/',
    logo: 'canva',
    bordered: true,
    supportedRegions: ['Global']
  },
  {
    id: 'suno',
    name: 'Suno',
    url: 'https://suno.com/',
    logo: 'suno',
    bordered: true,
    supportedRegions: ['Global']
  },
  {
    id: 'napkin',
    name: 'Napkin AI',
    url: 'https://app.napkin.ai/',
    logo: 'napkin',
    bordered: true,
    supportedRegions: ['Global']
  },
  {
    id: 'lovable',
    name: 'Lovable',
    url: 'https://lovable.dev/',
    logo: 'lovable',
    bordered: true,
    supportedRegions: ['Global']
  },
  {
    id: 'v0',
    name: 'v0',
    url: 'https://v0.app/',
    logo: 'v0',
    bordered: true,
    supportedRegions: ['Global']
  }
]

/**
 * A mini app that ships inside the Cherry package, listed for the launcher BEFORE it
 * is installed. Display data only — `resources/builtin-mini-apps/<appId>/manifest.json`
 * is the source of truth, re-read and fully validated at install time. Permissions,
 * network and version are never taken from here.
 */
export interface BuiltinMiniApp {
  appId: string
  /** The manifest field verbatim — the CI test asserts equality with the shipped package. */
  name: LocalizedText
  /** Package-relative path to a build-time 128x128 WebP. See the catalog test. */
  icon: string
}

/** Empty on purpose: this release ships the slot, not the contents. */
export const BUILTIN_MINI_APPS: BuiltinMiniApp[] = []
