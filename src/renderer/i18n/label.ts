/**
 * 对于需要动态获取的翻译文本：
 * 1. 储存 key -> i18n-key 的 keyMap
 * 2. 通过函数翻译文本
 */

import { loggerService } from '@logger'
import { LOCAL_EMBEDDING_PROVIDER_ID } from '@shared/data/presets/localEmbedding'
import { LOCAL_LLM_PROVIDER_ID, type LocalMemoryMode } from '@shared/data/presets/localLlm'
import { type BuiltinMcpServerName, BuiltinMcpServerNames } from '@shared/utils/mcp'

const logger = loggerService.withContext('i18n:label')

const getLabelKey = (keyMap: Record<string, string>, key: string, fallback?: string) => {
  const labelKey = keyMap[key]
  if (labelKey) {
    return labelKey
  } else {
    logger.error(`Missing key ${key}`)
    return fallback ?? key
  }
}

export const localMemoryModeKeys = {
  balanced: {
    label: 'settings.dependencies.localModels.mode.balanced',
    hint: 'settings.dependencies.localModels.mode.balancedHint'
  },
  performance: {
    label: 'settings.dependencies.localModels.mode.performance',
    hint: 'settings.dependencies.localModels.mode.performanceHint'
  },
  cpu: { label: 'settings.dependencies.localModels.mode.cpu', hint: 'settings.dependencies.localModels.mode.cpuHint' }
} as const satisfies Record<LocalMemoryMode, { label: string; hint: string }>

const localBuiltinProviderKeyMap = {
  [LOCAL_EMBEDDING_PROVIDER_ID]: 'provider.local-embedding',
  [LOCAL_LLM_PROVIDER_ID]: 'provider.local-llm'
} as const

const providerKeyMap = {
  '302ai': 'provider.302ai',
  aihubmix: 'provider.aihubmix',
  alayanew: 'provider.alayanew',
  'amd-tokenlab': 'provider.amd-tokenlab',
  anthropic: 'provider.anthropic',
  'aws-bedrock': 'provider.aws-bedrock',
  'azure-openai': 'provider.azure-openai',
  baichuan: 'provider.baichuan',
  'baidu-cloud': 'provider.baidu-cloud',
  burncloud: 'provider.burncloud',
  cherryai: 'provider.cherryai',
  cherryin: 'provider.cherryin',
  'claude-code': 'provider.claude-code',
  commandcode: 'provider.commandcode',
  copilot: 'provider.copilot',
  dashscope: 'provider.dashscope',
  deepseek: 'provider.deepseek',
  dmxapi: 'provider.dmxapi',
  doubao: 'provider.doubao',
  fireworks: 'provider.fireworks',
  gemini: 'provider.gemini',
  'gitee-ai': 'provider.gitee-ai',
  github: 'provider.github',
  gpustack: 'provider.gpustack',
  grok: 'provider.grok',
  'grok-cli': 'provider.grok-cli',
  groq: 'provider.groq',
  hunyuan: 'provider.hunyuan',
  hyperbolic: 'provider.hyperbolic',
  infini: 'provider.infini',
  jina: 'provider.jina',
  lanyun: 'provider.lanyun',
  litellm: 'provider.litellm',
  lmstudio: 'provider.lmstudio',
  minimax: 'provider.minimax',
  mistral: 'provider.mistral',
  modelscope: 'provider.modelscope',
  moonshot: 'provider.moonshot',
  'new-api': 'provider.new-api',
  nvidia: 'provider.nvidia',
  o3: 'provider.o3',
  ocoolai: 'provider.ocoolai',
  ovms: 'provider.ovms',
  ollama: 'provider.ollama',
  omlx: 'provider.omlx',
  openai: 'provider.openai',
  'openai-codex': 'provider.openai-codex',
  openrouter: 'provider.openrouter',
  perplexity: 'provider.perplexity',
  ph8: 'provider.ph8',
  ppio: 'provider.ppio',
  qiniu: 'provider.qiniu',
  'qwen-token-plan': 'provider.qwen-token-plan',
  qwencloud: 'provider.qwencloud',
  qwenlm: 'provider.qwenlm',
  'radeon-cloud': 'provider.radeon-cloud',
  'rapid-mlx': 'provider.rapid-mlx',
  silicon: 'provider.silicon',
  stepfun: 'provider.stepfun',
  'tencent-cloud-ti': 'provider.tencent-cloud-ti',
  together: 'provider.together',
  tokendance: 'provider.tokendance',
  tokenhub: 'provider.tokenhub',
  uncensoredlabs: 'provider.uncensoredlabs',
  vertexai: 'provider.vertexai',
  voyageai: 'provider.voyageai',
  xirang: 'provider.xirang',
  yi: 'provider.yi',
  zhinao: 'provider.zhinao',
  zhipu: 'provider.zhipu',
  poe: 'provider.poe',
  aionly: 'provider.aionly',
  longcat: 'provider.longcat',
  huggingface: 'provider.huggingface',
  sophnet: 'provider.sophnet',
  gateway: 'provider.ai-gateway',
  cerebras: 'provider.cerebras',
  mimo: 'provider.mimo',
  'minimax-global': 'provider.minimax-global',
  'moonshot-global': 'provider.moonshot-global',
  zai: 'provider.zai',
  ...localBuiltinProviderKeyMap,
  opencode: 'provider.opencode',
  comfyui: 'provider.comfyui'
} as const

/**
 * 获取内置供应商的本地化标签
 * @param id - 供应商的id
 * @param fallback - 未登记该 id 时直接返回的值；省略时记录缺失 key
 * @returns 本地化后的供应商名称
 * @remarks
 * 该函数仅用于获取内置供应商的 i18n label
 *
 * 对于可能处理自定义供应商的情况，使用 getProviderName 或 getFancyProviderName 更安全
 */
export const getProviderLabelKey = (id: string, fallback?: string): string => {
  if (fallback !== undefined && !Object.hasOwn(providerKeyMap, id)) return fallback
  return getLabelKey(providerKeyMap, id)
}

// Must cover every FILE_PROCESSOR_IDS entry: getLabelKey falls back to the raw
// id (and logs an error) for anything missing, so a gap here surfaces as
// "local-document" sitting in a dropdown among properly named siblings.
const fileProcessorKeyMap = {
  doc2x: 'provider.doc2x',
  mineru: 'provider.mineru',
  ovocr: 'provider.ovocr',
  paddleocr: 'provider.paddleocr',
  'local-paddleocr': 'settings.tool.file_processing.processors.local_paddleocr.name',
  'local-document': 'settings.tool.file_processing.processors.local_document.name',
  system: 'provider.system',
  tesseract: 'provider.tesseract',
  minicpm: 'settings.tool.file_processing.processors.minicpm.name',
  mistral: 'provider.mistral',
  jina: 'provider.jina',
  'open-mineru': 'provider.open-mineru'
} as const

export const getFileProcessorLabelKey = (id: string): string => {
  return getLabelKey(fileProcessorKeyMap, id)
}

const backupProgressKeyMap = {
  completed: 'backup.progress.completed',
  compressing: 'backup.progress.compressing',
  copying_database: 'backup.progress.copying_database',
  copying_files: 'backup.progress.copying_files',
  preparing: 'backup.progress.preparing',
  preparing_compression: 'backup.progress.preparing_compression',
  title: 'backup.progress.title',
  writing_data: 'backup.progress.writing_data'
} as const

export const getBackupProgressLabelKey = (key: string): string => {
  return getLabelKey(backupProgressKeyMap, key)
}

const restoreProgressKeyMap = {
  completed: 'restore.progress.completed',
  copying_files: 'restore.progress.copying_files',
  extracted: 'restore.progress.extracted',
  extracting: 'restore.progress.extracting',
  preparing: 'restore.progress.preparing',
  reading_data: 'restore.progress.reading_data',
  restoring_data: 'restore.progress.restoring_data',
  restoring_database: 'restore.progress.restoring_database',
  title: 'restore.progress.title',
  validating: 'restore.progress.validating'
}

export const getRestoreProgressLabelKey = (key: string): string => {
  return getLabelKey(restoreProgressKeyMap, key)
}

const titleKeyMap = {
  // TODO: update i18n key
  apps: 'title.apps',
  code: 'title.code',
  files: 'title.files',
  home: 'title.home',
  knowledge: 'title.knowledge',
  launchpad: 'title.launchpad',
  'mcp-servers': 'title.mcp-servers',
  notes: 'title.notes',
  paintings: 'title.paintings',
  settings: 'title.settings',
  translate: 'title.translate',
  agents: 'agent.sidebar_title'
} as const

export const getTitleLabelKey = (key: string): string => {
  return getLabelKey(titleKeyMap, key)
}

const themeModeKeyMap = {
  dark: 'settings.theme.dark',
  light: 'settings.theme.light',
  system: 'settings.theme.system'
} as const

export const getThemeModeLabelKey = (key: string): string => {
  return getLabelKey(themeModeKeyMap, key)
}

const sidebarIconKeyMap = {
  scheduled_tasks: 'settings.scheduledTasks.title',
  assistants: 'title.chat',
  agents: 'title.work',
  paintings: 'title.paintings',
  marketplace: 'extensions.title',
  translate: 'translate.title',
  mini_app: 'miniApp.title',
  knowledge: 'knowledge.title',
  files: 'files.title',
  code_tools: 'code.title',
  notes: 'notes.title',
  api_gateway: 'code.api_gateway.title',
  phone_remote: 'deviceConnections.title',
  archive: 'settings.data.trash.title'
} as const

export const getSidebarIconLabelKey = (key: string): string => {
  return getLabelKey(sidebarIconKeyMap, key)
}

// Transitional: feat renamed this to `getSidebarIconLabelKey` (above) and deleted
// the old one, but main's `components/app/Sidebar` still calls it. Kept until the
// chat carve brings feat's Sidebar; remove together with that.
const sidebarFavoriteKeyMap = {
  scheduled_tasks: 'settings.scheduledTasks.title',
  assistants: 'assistants.title',
  agents: 'title.work',
  store: 'assistants.presets.title',
  paintings: 'title.paintings',
  translate: 'translate.title',
  mini_app: 'miniApp.title',
  knowledge: 'knowledge.title',
  files: 'files.title',
  code_tools: 'code.title',
  notes: 'notes.title'
} as const
export const getSidebarFavoriteLabelKey = (key: string): string => {
  return getLabelKey(sidebarFavoriteKeyMap, key)
}

const selectionDescriptionKeyMap = {
  linux: 'selection.settings.toolbar.trigger_mode.description_note.linux',
  mac: 'selection.settings.toolbar.trigger_mode.description_note.mac',
  windows: 'selection.settings.toolbar.trigger_mode.description_note.windows'
} as const

export const getSelectionDescriptionLabelKey = (key: string): string => {
  return getLabelKey(selectionDescriptionKeyMap, key)
}

const paintingsImageSizeOptionsKeyMap = {
  auto: 'paintings.image_size_options.auto'
} as const

export const getPaintingsImageSizeOptionsLabelKey = (key: string): string => {
  return paintingsImageSizeOptionsKeyMap[key] ? getLabelKey(paintingsImageSizeOptionsKeyMap, key) : key
}

const paintingsQualityOptionsKeyMap = {
  auto: 'paintings.quality_options.auto',
  high: 'paintings.quality_options.high',
  low: 'paintings.quality_options.low',
  medium: 'paintings.quality_options.medium'
} as const

export const getPaintingsQualityOptionsLabelKey = (key: string): string => {
  return getLabelKey(paintingsQualityOptionsKeyMap, key)
}

const paintingsModerationOptionsKeyMap = {
  auto: 'paintings.moderation_options.auto',
  low: 'paintings.moderation_options.low'
} as const

export const getPaintingsModerationOptionsLabelKey = (key: string): string => {
  return getLabelKey(paintingsModerationOptionsKeyMap, key)
}

const paintingsBackgroundOptionsKeyMap = {
  auto: 'paintings.background_options.auto',
  opaque: 'paintings.background_options.opaque',
  transparent: 'paintings.background_options.transparent'
} as const

export const getPaintingsBackgroundOptionsLabelKey = (key: string): string => {
  return getLabelKey(paintingsBackgroundOptionsKeyMap, key)
}

const mcpTypeKeyMap = {
  inMemory: 'settings.mcp.types.inMemory',
  sse: 'settings.mcp.types.sse',
  stdio: 'settings.mcp.types.stdio',
  streamableHttp: 'settings.mcp.types.streamableHttp'
} as const

export const getMcpTypeLabelKey = (key: string): string => {
  return getLabelKey(mcpTypeKeyMap, key)
}

const miniAppsStatusKeyMap = {
  visible: 'settings.miniApps.visible',
  disabled: 'settings.miniApps.disabled'
} as const

export const getMiniAppsStatusLabelKey = (key: string): string => {
  return getLabelKey(miniAppsStatusKeyMap, key)
}

const httpMessageKeyMap = {
  '400': 'error.http.400',
  '401': 'error.http.401',
  '402': 'error.http.402',
  '403': 'error.http.403',
  '404': 'error.http.404',
  '429': 'error.http.429',
  '500': 'error.http.500',
  '502': 'error.http.502',
  '503': 'error.http.503',
  '504': 'error.http.504'
} as const

export const getHttpMessageLabelKey = (key: string): string => {
  return getLabelKey(httpMessageKeyMap, key)
}

const fileFieldKeyMap = {
  created_at: 'files.created_at',
  size: 'files.size',
  name: 'files.name'
} as const

export const getFileFieldLabelKey = (key: string): string => {
  return getLabelKey(fileFieldKeyMap, key)
}

const builtInMcpDescriptionKeyMap: Record<BuiltinMcpServerName, string> = {
  [BuiltinMcpServerNames.flomo]: 'settings.mcp.builtinServersDescriptions.flomo',
  [BuiltinMcpServerNames.qveris]: 'settings.mcp.builtinServersDescriptions.qveris',
  [BuiltinMcpServerNames.empiriolabs]: 'settings.mcp.builtinServersDescriptions.empiriolabs',
  [BuiltinMcpServerNames.kling]: 'settings.mcp.builtinServersDescriptions.kling',
  [BuiltinMcpServerNames.klingCn]: 'settings.mcp.builtinServersDescriptions.kling_cn',
  [BuiltinMcpServerNames.hypepaper]: 'settings.mcp.builtinServersDescriptions.hypepaper',
  [BuiltinMcpServerNames.supabird]: 'settings.mcp.builtinServersDescriptions.supabird',
  [BuiltinMcpServerNames.roam]: 'settings.mcp.builtinServersDescriptions.roam',
  [BuiltinMcpServerNames.markdownregistry]: 'settings.mcp.builtinServersDescriptions.markdownregistry',
  [BuiltinMcpServerNames.automatio]: 'settings.mcp.builtinServersDescriptions.automatio',
  [BuiltinMcpServerNames.brewser]: 'settings.mcp.builtinServersDescriptions.brewser',
  [BuiltinMcpServerNames.mcpAutoInstall]: 'settings.mcp.builtinServersDescriptions.mcp_auto_install',
  [BuiltinMcpServerNames.memory]: 'settings.mcp.builtinServersDescriptions.memory',
  [BuiltinMcpServerNames.sequentialThinking]: 'settings.mcp.builtinServersDescriptions.sequentialthinking',
  [BuiltinMcpServerNames.braveSearch]: 'settings.mcp.builtinServersDescriptions.brave_search',
  [BuiltinMcpServerNames.fetch]: 'settings.mcp.builtinServersDescriptions.fetch',
  [BuiltinMcpServerNames.filesystem]: 'settings.mcp.builtinServersDescriptions.filesystem',
  [BuiltinMcpServerNames.difyKnowledge]: 'settings.mcp.builtinServersDescriptions.dify_knowledge',
  [BuiltinMcpServerNames.python]: 'settings.mcp.builtinServersDescriptions.python',
  [BuiltinMcpServerNames.cloudbase]: 'settings.mcp.builtinServersDescriptions.cloudbase',
  [BuiltinMcpServerNames.didiMcp]: 'settings.mcp.builtinServersDescriptions.didi_mcp',
  [BuiltinMcpServerNames.browser]: 'settings.mcp.builtinServersDescriptions.browser',
  [BuiltinMcpServerNames.nowledgeMem]: 'settings.mcp.builtinServersDescriptions.nowledge_mem',
  [BuiltinMcpServerNames.hub]: 'settings.mcp.builtinServersDescriptions.hub'
} as const

export const getBuiltInMcpServerDescriptionLabelKey = (key: string): string => {
  return getLabelKey(builtInMcpDescriptionKeyMap, key, 'settings.mcp.builtinServersDescriptions.no')
}

const builtinToolLabelKeyMap = {
  agent_create: 'agent.tools.builtin.agent_create.label',
  agent_delegate: 'agent.tools.builtin.agent_delegate.label',
  agent_list: 'agent.tools.builtin.agent_list.label',
  apply_setting: 'agent.tools.builtin.apply_setting.label',
  assistant_create: 'agent.tools.builtin.assistant_create.label',
  automation_repl: 'agent.tools.builtin.automation_repl.label',
  automation_repl_reset: 'agent.tools.builtin.automation_repl_reset.label',
  Bash: 'agent.tools.builtin.Bash.label',
  bash: 'agent.tools.builtin.bash.label',
  cli_install: 'agent.tools.builtin.cli_install.label',
  cli_list: 'agent.tools.builtin.cli_list.label',
  cli_search: 'agent.tools.builtin.cli_search.label',
  codemode: 'agent.tools.builtin.codemode.label',
  config: 'agent.tools.builtin.config.label',
  config_update: 'agent.tools.builtin.config_update.label',
  create_agent: 'agent.tools.builtin.create_agent.label',
  create_assistant: 'agent.tools.builtin.create_assistant.label',
  create_goal: 'agent.tools.builtin.create_goal.label',
  cron: 'agent.tools.builtin.cron.label',
  data_api: 'agent.tools.builtin.data_api.label',
  delegation_cancel: 'agent.tools.builtin.delegation_cancel.label',
  diagnose: 'agent.tools.builtin.diagnose.label',
  doctor_fix: 'agent.tools.builtin.doctor_fix.label',
  Edit: 'agent.tools.builtin.Edit.label',
  edit: 'agent.tools.builtin.edit.label',
  exit_plan_mode: 'agent.tools.builtin.exit_plan_mode.label',
  find: 'agent.tools.builtin.find.label',
  fs_read: 'agent.tools.builtin.fs_read.label',
  generate_image: 'agent.tools.builtin.generate_image.label',
  get_goal: 'agent.tools.builtin.get_goal.label',
  Glob: 'agent.tools.builtin.Glob.label',
  Grep: 'agent.tools.builtin.Grep.label',
  grep: 'agent.tools.builtin.grep.label',
  install_mcp_server: 'agent.tools.builtin.install_mcp_server.label',
  install_skill: 'agent.tools.builtin.install_skill.label',
  interrupt_agent: 'agent.tools.builtin.interrupt_agent.label',
  js: 'agent.tools.builtin.js.label',
  kb_list: 'agent.tools.builtin.kb_list.label',
  kb_manage: 'agent.tools.builtin.kb_manage.label',
  kb_read: 'agent.tools.builtin.kb_read.label',
  kb_search: 'agent.tools.builtin.kb_search.label',
  list_agents: 'agent.tools.builtin.list_agents.label',
  list_mcp_skills: 'agent.tools.builtin.list_mcp_skills.label',
  load_mcp_skill: 'agent.tools.builtin.load_mcp_skill.label',
  ls: 'agent.tools.builtin.ls.label',
  mcp_events_list: 'agent.tools.builtin.mcp_events_list.label',
  mcp_events_unwatch: 'agent.tools.builtin.mcp_events_unwatch.label',
  mcp_events_watch: 'agent.tools.builtin.mcp_events_watch.label',
  mcp_resource_list: 'agent.tools.builtin.mcp_resource_list.label',
  mcp_resource_read: 'agent.tools.builtin.mcp_resource_read.label',
  mcp_task_cancel: 'agent.tools.builtin.mcp_task_cancel.label',
  mcp_task_list: 'agent.tools.builtin.mcp_task_list.label',
  mcp_task_status: 'agent.tools.builtin.mcp_task_status.label',
  memory: 'agent.tools.builtin.memory.label',
  move_to_trash: 'agent.tools.builtin.move_to_trash.label',
  navigate: 'agent.tools.builtin.navigate.label',
  notify: 'agent.tools.builtin.notify.label',
  PowerShell: 'agent.tools.builtin.powershell.label',
  powershell: 'agent.tools.builtin.powershell.label',
  preference: 'agent.tools.builtin.preference.label',
  prepare_diagnostic_report: 'agent.tools.builtin.prepare_diagnostic_report.label',
  probe_endpoint: 'agent.tools.builtin.probe_endpoint.label',
  product_info: 'agent.tools.builtin.product_info.label',
  Read: 'agent.tools.builtin.Read.label',
  read: 'agent.tools.builtin.read.label',
  read_file: 'agent.tools.builtin.read_file.label',
  read_image: 'agent.tools.builtin.read_image.label',
  read_mcp_skill_file: 'agent.tools.builtin.read_mcp_skill_file.label',
  render_ui: 'agent.tools.builtin.render_ui.label',
  report: 'agent.tools.builtin.report.label',
  report_artifacts: 'agent.tools.builtin.report_artifacts.label',
  reset: 'agent.tools.builtin.reset.label',
  save_attachment: 'agent.tools.builtin.save_attachment.label',
  search_skills: 'agent.tools.builtin.search_skills.label',
  send_message: 'agent.tools.builtin.send_message.label',
  session: 'agent.tools.builtin.session.label',
  session_create: 'agent.tools.builtin.session_create.label',
  session_deliveries: 'agent.tools.builtin.session_deliveries.label',
  session_list: 'agent.tools.builtin.session_list.label',
  session_read: 'agent.tools.builtin.session_read.label',
  session_rename: 'agent.tools.builtin.session_rename.label',
  session_search: 'agent.tools.builtin.session_search.label',
  session_send: 'agent.tools.builtin.session_send.label',
  shell_task_list: 'agent.tools.builtin.shell_task_list.label',
  shell_task_read: 'agent.tools.builtin.shell_task_read.label',
  shell_task_stop: 'agent.tools.builtin.shell_task_stop.label',
  skill: 'agent.tools.builtin.skill.label',
  subagent: 'agent.tools.builtin.subagent.label',
  subagent_fork: 'agent.tools.builtin.subagent_fork.label',
  terminal_close: 'agent.tools.builtin.terminal_close.label',
  terminal_list: 'agent.tools.builtin.terminal_list.label',
  terminal_open: 'agent.tools.builtin.terminal_open.label',
  terminal_read: 'agent.tools.builtin.terminal_read.label',
  terminal_send: 'agent.tools.builtin.terminal_send.label',
  terminal_signal: 'agent.tools.builtin.terminal_signal.label',
  to_markdown: 'agent.tools.builtin.to_markdown.label',
  todo_write: 'agent.tools.builtin.todo_write.label',
  tool_search: 'agent.tools.builtin.tool_search.label',
  ToolSearch: 'agent.tools.builtin.tool_search.label',
  update_agent: 'agent.tools.builtin.update_agent.label',
  update_goal: 'agent.tools.builtin.update_goal.label',
  vcc_recall: 'agent.tools.builtin.vcc_recall.label',
  web_fetch: 'agent.tools.builtin.web_fetch.label',
  web_search: 'agent.tools.builtin.web_search.label',
  Workflow: 'agent.tools.builtin.Workflow.label',
  Write: 'agent.tools.builtin.Write.label',
  write: 'agent.tools.builtin.write.label'
} as const

export const BUILTIN_TOOL_LABEL_KEYS: Readonly<Record<string, string>> = builtinToolLabelKeyMap

export const getBuiltinToolLabelKey = (name: string): string | undefined =>
  Object.hasOwn(builtinToolLabelKeyMap, name) ? (builtinToolLabelKeyMap as Record<string, string>)[name] : undefined
