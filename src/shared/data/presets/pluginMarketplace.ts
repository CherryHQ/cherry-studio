import type {
  PluginMarketplaceCategory,
  PluginMarketplaceInstall,
  PluginMarketplaceItem,
  PluginMarketplaceParam
} from '@shared/types/pluginMarketplace'
import { type BuiltinMcpServerName, BuiltinMcpServerNames } from '@shared/utils/mcp'

type BuiltinInstall = Extract<PluginMarketplaceInstall, { kind: 'builtin' }>

const server = (
  name: BuiltinMcpServerName,
  options: Partial<Pick<BuiltinInstall, 'auth' | 'params' | 'variants'>> = {}
): BuiltinInstall => ({ kind: 'builtin', name, auth: 'none', params: [], ...options })

const apiKey = (key: string, required = true): PluginMarketplaceParam => ({
  in: 'env',
  key,
  label: 'API Key',
  labelKey: 'settings.provider.api_key.label',
  required
})

const entry = (
  id: string,
  name: string | { zh: string; en: string },
  category: PluginMarketplaceCategory | null,
  description: { zh: string; en: string },
  install: PluginMarketplaceInstall,
  pinnedRank: number | null = null
): PluginMarketplaceItem => ({
  id,
  name: typeof name === 'string' ? { zh: name, en: name } : name,
  description,
  icon: null,
  category,
  docUrl: null,
  install,
  confirmTools: [],
  pinnedRank,
  calls7d: null
})

/** Every entry this version knows how to name, configure and install. */
const PRESET_ENTRIES: readonly PluginMarketplaceItem[] = [
  entry(
    'fetch',
    'Fetch',
    'search-research',
    { zh: '读取网页内容', en: 'Read web pages' },
    server(BuiltinMcpServerNames.fetch)
  ),
  entry(
    'flomo',
    'flomo',
    'notes-files',
    { zh: '快速记录笔记和想法', en: 'Capture notes and ideas' },
    server(BuiltinMcpServerNames.flomo, { auth: 'oauth' })
  ),
  entry(
    'brave-search',
    'Brave Search',
    'search-research',
    { zh: '搜索网页和本地信息', en: 'Search the web and local places' },
    server(BuiltinMcpServerNames.braveSearch, { auth: 'key', params: [apiKey('BRAVE_API_KEY')] })
  ),
  entry(
    'filesystem',
    'Filesystem',
    'notes-files',
    { zh: '读写指定目录里的文件', en: 'Read and write files in a folder you choose' },
    server(BuiltinMcpServerNames.filesystem, {
      params: [
        {
          in: 'env',
          key: 'WORKSPACE_ROOT',
          label: 'Allowed folder',
          labelKey: 'marketplace.plugin.param.folder',
          required: false
        }
      ]
    })
  ),
  entry(
    'git',
    'Git',
    'dev-data',
    { zh: '管理分支、工作树和改动', en: 'Manage branches, worktrees and changes' },
    { kind: 'official', pluginId: 'cherry.git' },
    5
  ),
  entry(
    'github',
    'GitHub',
    'dev-data',
    { zh: '处理提交、PR 和 CI 检查', en: 'Work with commits, pull requests and CI checks' },
    { kind: 'official', pluginId: 'cherry.github' },
    6
  ),
  entry(
    'kling',
    { zh: '可灵 AI', en: 'Kling AI' },
    'creative-marketing',
    { zh: '生成图片和视频', en: 'Generate images and videos' },
    server(BuiltinMcpServerNames.klingCn, {
      auth: 'oauth',
      variants: [
        {
          name: BuiltinMcpServerNames.klingCn,
          label: { zh: '国内版', en: 'Mainland China' },
          labelKey: 'marketplace.plugin.variant.china'
        },
        {
          name: BuiltinMcpServerNames.kling,
          label: { zh: '国际版', en: 'Global' },
          labelKey: 'marketplace.plugin.variant.global'
        }
      ]
    })
  ),
  entry(
    'memory',
    'Memory',
    'notes-files',
    { zh: '跨对话记住你的信息', en: 'Remember things about you across chats' },
    server(BuiltinMcpServerNames.memory, {
      params: [
        {
          in: 'env',
          key: 'MEMORY_FILE_PATH',
          label: 'Memory file',
          labelKey: 'marketplace.plugin.param.memory_file',
          required: false
        }
      ]
    })
  ),
  entry(
    'python',
    'Python',
    'dev-data',
    { zh: '在沙盒里运行 Python 代码', en: 'Run Python code in a sandbox' },
    server(BuiltinMcpServerNames.python)
  ),
  entry(
    'sequentialthinking',
    'Sequential Thinking',
    null,
    { zh: '把复杂问题拆成步骤', en: 'Break complex problems into steps' },
    server(BuiltinMcpServerNames.sequentialThinking)
  ),
  entry(
    'dify-knowledge',
    'Dify Knowledge',
    'dev-data',
    { zh: '检索 Dify 知识库', en: 'Search your Dify knowledge bases' },
    server(BuiltinMcpServerNames.difyKnowledge, {
      auth: 'key',
      params: [
        apiKey('DIFY_KEY'),
        { in: 'args', key: '0', label: 'API Host', labelKey: 'settings.provider.api_host', required: true }
      ]
    })
  ),
  entry(
    'nowledge-mem',
    'Nowledge Mem',
    'notes-files',
    { zh: '把对话和笔记存进本机记忆', en: 'Keep chats and notes in local memory' },
    server(BuiltinMcpServerNames.nowledgeMem)
  ),
  entry(
    'hypepaper',
    'HypePaper',
    'search-research',
    { zh: '查找论文、基准结果和代码', en: 'Find papers, benchmark results and code' },
    server(BuiltinMcpServerNames.hypepaper, { auth: 'oauth' })
  ),
  entry(
    'cloudbase',
    'CloudBase',
    'dev-data',
    { zh: '管理云开发数据库和云函数', en: 'Manage CloudBase databases and cloud functions' },
    server(BuiltinMcpServerNames.cloudbase, { auth: 'oauth' })
  ),
  entry(
    'empiriolabs',
    'EmpirioLabs AI',
    'creative-marketing',
    { zh: '生成图像、视频、语音和音乐', en: 'Generate images, video, speech and music' },
    server(BuiltinMcpServerNames.empiriolabs, { auth: 'oauth' })
  ),
  entry(
    'didi-mcp',
    { zh: '滴滴', en: 'DiDi' },
    null,
    { zh: '叫车、估价和查询行程', en: 'Book rides, estimate fares and track trips' },
    server(BuiltinMcpServerNames.didiMcp, { auth: 'key', params: [apiKey('DIDI_API_KEY')] })
  ),
  entry(
    'supabird',
    'SupaBird',
    'creative-marketing',
    { zh: '起草、定时和发布社交帖子', en: 'Draft, schedule and publish social posts' },
    server(BuiltinMcpServerNames.supabird, { auth: 'oauth' })
  ),
  entry(
    'qveris',
    'QVeris',
    'dev-data',
    { zh: '查找并调用外部能力', en: 'Find and call external capabilities' },
    server(BuiltinMcpServerNames.qveris, { auth: 'oauth', params: [apiKey('QVERIS_API_KEY', false)] })
  ),
  entry(
    'markdownregistry',
    'Markdown Registry',
    'dev-data',
    { zh: '查找智能体技能和它们的改动', en: 'Find agent skills and see what changed' },
    server(BuiltinMcpServerNames.markdownregistry)
  ),
  entry(
    'mcp-auto-install',
    'MCP Auto Install',
    null,
    { zh: '查找并安装 MCP 服务器（测试版）', en: 'Find and install MCP servers (beta)' },
    server(BuiltinMcpServerNames.mcpAutoInstall)
  )
]

/** Held back from new installs for now; servers people already added keep working. */
const HELD_ENTRY_IDS: ReadonlySet<string> = new Set(['dify-knowledge', 'didi-mcp'])

/** Plugin market entries shipped with the app, in the order used until real call counts exist. */
export const PRESET_PLUGIN_MARKETPLACE_ITEMS: readonly PluginMarketplaceItem[] = PRESET_ENTRIES.filter(
  ({ id }) => !HELD_ENTRY_IDS.has(id)
)

/** Entries that stay listed when the hosted catalog does not mention their preset. */
const RESIDENT_ENTRY_IDS: ReadonlySet<string> = new Set(['mcp-auto-install'])

/** Every preset name that belongs to an entry, including its variants. */
export function getPluginMarketplaceServerNames(item: PluginMarketplaceItem): readonly BuiltinMcpServerName[] {
  if (item.install.kind !== 'builtin') return []
  return item.install.variants?.map((variant) => variant.name) ?? [item.install.name]
}

const itemsByServerName = new Map(
  PRESET_ENTRIES.flatMap((item) => getPluginMarketplaceServerNames(item).map((name) => [name as string, item] as const))
)

/** The entry an installed preset belongs to. */
export function findPluginMarketplaceItemByServerName(name: string): PluginMarketplaceItem | undefined {
  return itemsByServerName.get(name)
}

/** Adds the resident entries a hosted catalog leaves out. */
export function withResidentPluginMarketplaceItems(items: readonly PluginMarketplaceItem[]): PluginMarketplaceItem[] {
  const listed = new Set(items.flatMap((item) => [item.id, ...getPluginMarketplaceServerNames(item)]))
  return [
    ...items,
    ...PRESET_ENTRIES.filter(
      (item) =>
        RESIDENT_ENTRY_IDS.has(item.id) &&
        ![item.id, ...getPluginMarketplaceServerNames(item)].some((key) => listed.has(key))
    )
  ]
}

/** Whether an installed server came from this entry. Presets carry no market ID and match by name. */
export function isPluginMarketplaceServer(
  item: PluginMarketplaceItem,
  server: { readonly name: string; readonly installSource?: string | null; readonly marketplaceId?: string | null }
): boolean {
  if (server.installSource !== 'builtin') return server.marketplaceId === item.id
  if (item.install.kind === 'builtin') return getPluginMarketplaceServerNames(item).some((name) => name === server.name)
  return findPluginMarketplaceItemByServerName(server.name)?.id === item.id
}
