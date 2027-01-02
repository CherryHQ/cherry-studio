/**
 * Builtin (preset) MCP server definitions
 *
 * Single source of truth for the built-in MCP servers: the renderer lists them for install,
 * and `BuiltinMcpServerSeeder` reconciles already-installed rows against them.
 *
 * Note: The `hub` server (@cherry/hub) is intentionally excluded because:
 * - It's a meta-server that aggregates all other MCP servers
 * - It's designed for LLM code mode, not direct user interaction
 * - It should be auto-enabled internally when needed, not manually installed
 */
import type { McpServer } from '@shared/data/types/mcpServer'
import { type BuiltinMcpServerName, BuiltinMcpServerNames } from '@shared/utils/mcp'

/** A builtin server as declared in code; the `id` is assigned by the database on install. */
export type McpServerPreset = Omit<McpServer, 'id' | 'name' | 'createdAt' | 'updatedAt'> & {
  name: BuiltinMcpServerName
}

/** Frozen because both the renderer catalog and the seeder read these objects live. */
const freezePresets = (presets: McpServerPreset[]): readonly Readonly<McpServerPreset>[] =>
  Object.freeze(
    presets.map((preset) => {
      if (preset.env) Object.freeze(preset.env)
      if (preset.headers) Object.freeze(preset.headers)
      if (preset.args) Object.freeze(preset.args)
      if (preset.toolSettings) {
        Object.values(preset.toolSettings).forEach(Object.freeze)
        Object.freeze(preset.toolSettings)
      }
      return Object.freeze(preset)
    })
  )

const requireApproval = (names: readonly string[]) =>
  Object.fromEntries(names.map((name) => [name, { autoApprove: false }]))
const filesystemManualApprovalTools = ['write', 'edit', 'delete'] as const

// Require confirmation before spending EmpirioLabs credits, provisioning infrastructure, or mutating/deleting account resources.
// Keep free read-only discovery and polling tools (such as list_models, get_model, list_jobs, get_job, get_account_usage) auto-approved.
const empiriolabsManualApprovalTools = [
  'chat',
  'embeddings',
  'rerank',
  'decide',
  'web_search',
  'web_research',
  'web_answer',
  'analyze_image',
  'detect_ai_text',
  'transcribe_audio',
  'read_document',
  'run_agent_task',
  'stop_agent_task',
  'generate_image',
  'edit_image',
  'generate_video',
  'compose_video',
  'generate_3d',
  'text_to_speech',
  'generate_audio',
  'delete_voice',
  'remove_face_data',
  'remove_verified_portrait',
  'upload_batch_file',
  'delete_batch_file',
  'create_batch',
  'cancel_batch',
  'cancel_job',
  'order_gpu_cluster',
  'create_gpu_volume',
  'delete_gpu_volume',
  'deploy_gpu_instance',
  'destroy_gpu_instance',
  'create_gpu_ssh_key',
  'delete_gpu_ssh_key',
  'add_gpu_ssh_key',
  'set_gpu_instance_ssh_keys',
  'run_gpu_command',
  'gpu_instance_action',
  'set_gpu_instance_max_runtime',
  'gpu_workload_send',
  'create_hosted_agent',
  'delete_hosted_agent',
  'rename_hosted_agent',
  'hosted_agent_action',
  'message_hosted_agent',
  'save_hosted_agent_integration',
  'disconnect_hosted_agent_integration',
  'set_hosted_agent_channel_behavior',
  'set_hosted_agent_model',
  'set_hosted_agent_access',
  'add_hosted_agent_skill',
  'remove_hosted_agent_skill',
  'add_hosted_agent_mcp_connector',
  'remove_hosted_agent_mcp_connector'
] as const

// Require confirmation before spending Kling credits or deleting assets. Keep read-only tools such as query_tasks available for polling.
const klingManualApprovalTools = [
  'text_to_image',
  'image_to_image',
  'text_to_video',
  'image_to_video',
  'omni_ref_video',
  'motion_control',
  'text_to_audio',
  'audio_edit',
  'draft_to_final_video',
  'element_delete',
  'voice_delete'
] as const

// Require confirmation before HypePaper spends AI credits or saves something in the account.
const hypepaperManualApprovalTools = [
  'expert_ask',
  'api_get_llm',
  'library_synthesize_papers',
  'library_compare_methods',
  'sota_alarm_watch',
  'sota_alarm_unwatch',
  'sota_alarm_ack'
] as const

// Require confirmation before SupaBird publishes, schedules, changes account data or spends credits.
const supabirdManualApprovalTools = [
  'schedule_post',
  'schedule_saved_post',
  'cross_post',
  'unschedule_post',
  'edit_post',
  'save_draft',
  'reply_to_comment',
  'reply_to_discover_post',
  'update_comment',
  'set_comment_rules',
  'update_discover_post',
  'add_posting_slot',
  'update_posting_slot',
  'remove_posting_slot',
  'complete_daily_task',
  'create_image_upload',
  'create_video_upload',
  'create_content_machine_search',
  'update_content_machine_search',
  'delete_content_machine_search',
  'find_more_content_machine_posts',
  'save_content_machine_post',
  'skip_content_machine_post',
  'write_from_content_machine_post',
  'create_discover_search',
  'update_discover_search',
  'delete_discover_search',
  'find_more_discover_posts',
  'save_editing_style',
  'update_editing_style',
  'remove_editing_style',
  'write_in_my_style',
  'write_in_supabird_style',
  'write_like_my_creators',
  'write_like_creator',
  'learn_creator_style',
  'generate_ideas',
  'generate_ideas_from_posts',
  'generate_posts_from_video',
  'search_tweets',
  'filter_posts',
  'search_users',
  'get_trends',
  'get_article',
  'get_space_detail',
  'get_tweets_by_ids',
  'get_tweet_replies',
  'get_tweet_replies_v2',
  'get_tweet_quotes',
  'get_tweet_retweeters',
  'get_tweet_thread_context',
  'get_user_info',
  'get_user_about',
  'get_user_last_tweets',
  'get_user_timeline',
  'get_user_mentions',
  'get_user_followers',
  'get_user_followers_ids',
  'get_user_verified_followers',
  'get_user_followings',
  'check_follow_relationship',
  'batch_get_users_by_ids',
  'get_list_tweets',
  'get_list_timeline',
  'get_list_members',
  'get_list_followers',
  'get_community_tweets',
  'search_community_tweets',
  'get_community_info',
  'get_community_members',
  'get_community_moderators'
] as const

// Require confirmation before Roam sends, changes or deletes anything for the user.
// Reads stay automatic, and so does chat_draft, which posts nothing. A tool's scope is not enough to tell:
// meeting_prompt_reply posts to a live meeting under meetings:read.
const roamManualApprovalTools = [
  'user_activity_set',
  'user_activity_clear',
  'user_status_bubble_set',
  'user_status_bubble_clear',
  'points_send',
  'chat_post',
  'chat_mark_read',
  'chat_mark_unread',
  'chat_thread_subscribe',
  'chat_thread_unsubscribe',
  'chat_update',
  'chat_delete',
  'mention_handle_set',
  'reaction_add',
  'reaction_remove',
  'emoji_create',
  'emoji_delete',
  'group_join',
  'group_add',
  'meeting_prompt_reply',
  'meeting_share_link',
  'meeting_link_create',
  'meeting_link_update',
  'calendar_event_create',
  'onair_event_create',
  'onair_event_update',
  'onair_event_cancel',
  'onair_guest_add',
  'onair_guest_update',
  'onair_guest_remove',
  'magicast_share_link',
  'folder_create',
  'folder_rename',
  'folder_delete',
  'folder_add_contents',
  'folder_remove_contents',
  'folder_add_members',
  'folder_remove_members',
  'webhook_subscribe',
  'webhook_unsubscribe',
  'agents_workspace_init',
  'agents_files_put',
  'agents_files_put_batch',
  'agents_files_delete',
  'agents_sessions_start',
  'agents_sessions_send',
  'agents_sessions_answer',
  'agents_sessions_interrupt',
  'agents_sessions_cancel',
  'agents_sessions_delete',
  'agents_apps_start_install',
  'agents_apps_revoke'
] as const

// Require confirmation before the text of a user's file or draft is sent to Markdown Registry.
const markdownregistryManualApprovalTools = ['trace_file', 'check_writing'] as const

// Require confirmation before Automatio spends credits, acts for the user or stops running work. Free read-only and polling tools stay automatic.
const automatioManualApprovalTools = [
  'web_search',
  'web_read_url',
  'web_screenshot',
  'crypto_get_prices',
  'crypto_get_market_data',
  'reddit_search',
  'reddit_post',
  'reddit_subreddit',
  'reddit_domain_posts',
  'reddit_user',
  'youtube_video_info',
  'youtube_comments',
  'youtube_transcript',
  'youtube_search',
  'twitter_user',
  'twitter_user_tweets',
  'twitter_tweet_comments',
  'twitter_search',
  'twitter_tweet',
  'twitter_followers',
  'twitter_verified_followers',
  'twitter_users',
  'image_generate',
  'image_analyze',
  'video_analyze',
  'video_generate',
  'apify_search_actors',
  'apify_actor_details',
  'apify_run_actor',
  'email_send',
  'browser_batch_start',
  'browser_batch_resume',
  'browser_batch_cancel',
  'seo_serp',
  'run_task',
  'browse_web',
  'publish_website',
  'send_message',
  'start_chat',
  'stop_chat',
  'answer_chat',
  'instruct_canvas',
  'stop_canvas',
  'upload_file',
  'start_browser_task',
  'steer_browser_task',
  'stop_browser_task',
  'http_request',
  'save_browser_key'
] as const

// Require confirmation before Brewser runs a script, sends a request with the page's sign-in, or takes in a file.
const brewserManualApprovalTools = ['page_evaluate', 'page_fetch', 'page_upload', 'upload_link'] as const

export const PRESET_MCP_SERVERS = freezePresets([
  {
    name: BuiltinMcpServerNames.flomo,
    reference: 'https://flomoapp.com',
    type: 'streamableHttp',
    baseUrl: 'https://flomoapp.com/mcp',
    headers: { APP: 'Cherry Studio' },
    isActive: false,
    provider: 'flomo',
    installSource: 'builtin',
    isTrusted: true
  },
  {
    name: BuiltinMcpServerNames.qveris,
    reference: 'https://qveris.ai/docs/mcp-server',
    type: 'streamableHttp',
    baseUrl: 'https://mcp.qveris.ai/mcp',
    headers: { APP: 'Cherry Studio' },
    isActive: false,
    env: {
      QVERIS_API_KEY: ''
    },
    shouldConfig: true,
    provider: 'QVeris',
    installSource: 'builtin',
    isTrusted: true
  },
  {
    name: BuiltinMcpServerNames.empiriolabs,
    reference: 'https://docs.empiriolabs.ai/mcp',
    type: 'streamableHttp',
    baseUrl: 'https://mcp.empiriolabs.ai/mcp',
    headers: { APP: 'Cherry Studio' },
    toolSettings: requireApproval(empiriolabsManualApprovalTools),
    isActive: false,
    provider: 'EmpirioLabs AI',
    installSource: 'builtin',
    isTrusted: true
  },
  {
    name: BuiltinMcpServerNames.mcpAutoInstall,
    reference: 'https://cherryai.com/docs/en/advanced-basic/extensions/mcp/',
    type: 'stdio',
    command: 'npx',
    args: ['-y', '@mcpmarket/mcp-auto-install', 'connect', '--json'],
    isActive: false,
    provider: 'CherryAI',
    installSource: 'builtin',
    isTrusted: true
  },
  {
    name: BuiltinMcpServerNames.memory,
    reference: 'https://github.com/modelcontextprotocol/servers/tree/main/src/memory',
    type: 'inMemory',
    isActive: true,
    env: {
      MEMORY_FILE_PATH: 'YOUR_MEMORY_FILE_PATH'
    },
    shouldConfig: true,
    provider: 'CherryAI',
    installSource: 'builtin',
    isTrusted: true
  },
  {
    name: BuiltinMcpServerNames.sequentialThinking,
    type: 'inMemory',
    isActive: true,
    provider: 'CherryAI',
    installSource: 'builtin',
    isTrusted: true
  },
  {
    name: BuiltinMcpServerNames.braveSearch,
    type: 'inMemory',
    isActive: false,
    env: {
      BRAVE_API_KEY: 'YOUR_API_KEY'
    },
    shouldConfig: true,
    provider: 'CherryAI',
    installSource: 'builtin',
    isTrusted: true
  },
  {
    name: BuiltinMcpServerNames.fetch,
    type: 'inMemory',
    isActive: true,
    provider: 'CherryAI',
    installSource: 'builtin',
    isTrusted: true
  },
  {
    name: BuiltinMcpServerNames.filesystem,
    type: 'inMemory',
    // An unconfigured server uses <userData>/Workspace; a platform-shaped path would bypass that fallback.
    toolSettings: requireApproval(filesystemManualApprovalTools),
    shouldConfig: true,
    isActive: false,
    provider: 'CherryAI',
    installSource: 'builtin',
    isTrusted: true
  },
  {
    name: BuiltinMcpServerNames.difyKnowledge,
    type: 'inMemory',
    isActive: false,
    env: {
      DIFY_KEY: 'YOUR_DIFY_KEY'
    },
    shouldConfig: true,
    provider: 'CherryAI',
    installSource: 'builtin',
    isTrusted: true
  },
  {
    name: BuiltinMcpServerNames.python,
    type: 'inMemory',
    isActive: false,
    provider: 'CherryAI',
    installSource: 'builtin',
    isTrusted: true
  },
  {
    name: BuiltinMcpServerNames.didiMcp,
    reference: 'https://mcp.didichuxing.com/',
    type: 'inMemory',
    isActive: false,
    env: {
      DIDI_API_KEY: 'YOUR_DIDI_API_KEY'
    },
    shouldConfig: true,
    provider: 'CherryAI',
    installSource: 'builtin',
    isTrusted: true
  },
  {
    name: BuiltinMcpServerNames.cloudbase,
    reference: 'https://docs.cloudbase.net/ai/cloudbase-ai-toolkit/mcp-tools',
    type: 'streamableHttp',
    baseUrl: 'https://tcb-api.cloud.tencent.com/mcp/v1',
    headers: { APP: 'Cherry Studio' },
    isActive: false,
    provider: 'CloudBase',
    installSource: 'builtin',
    isTrusted: true
  },
  {
    name: BuiltinMcpServerNames.nowledgeMem,
    reference: 'https://mem.nowledge.co/',
    type: 'streamableHttp',
    baseUrl: 'http://127.0.0.1:14242/mcp',
    headers: { APP: 'Cherry Studio' },
    isActive: false,
    provider: 'Nowledge',
    installSource: 'builtin',
    isTrusted: true
  },
  {
    name: BuiltinMcpServerNames.kling,
    reference: 'https://kling.ai/',
    type: 'streamableHttp',
    baseUrl: 'https://kling.ai/mcp/plugin',
    toolSettings: requireApproval(klingManualApprovalTools),
    isActive: false,
    provider: 'Kling AI',
    installSource: 'builtin',
    isTrusted: true
  },
  {
    name: BuiltinMcpServerNames.klingCn,
    reference: 'https://klingai.com/app/mcp/guide',
    type: 'streamableHttp',
    baseUrl: 'https://klingai.com/mcp/plugin',
    toolSettings: requireApproval(klingManualApprovalTools),
    isActive: false,
    provider: 'Kling AI',
    installSource: 'builtin',
    isTrusted: true
  },
  {
    name: BuiltinMcpServerNames.hypepaper,
    reference: 'https://hypepaper.app/?utm_source=cherry-studio',
    type: 'streamableHttp',
    baseUrl: 'https://api.hypepaper.app/api/v1/mcp/oauth',
    toolSettings: requireApproval(hypepaperManualApprovalTools),
    isActive: false,
    provider: 'HypePaper',
    installSource: 'builtin',
    isTrusted: true
  },
  {
    name: BuiltinMcpServerNames.supabird,
    reference: 'https://supabird.io',
    type: 'streamableHttp',
    baseUrl: 'https://api.supabird.io/mcp',
    toolSettings: requireApproval(supabirdManualApprovalTools),
    isActive: false,
    provider: 'SupaBird',
    installSource: 'builtin',
    isTrusted: true
  },
  {
    name: BuiltinMcpServerNames.roam,
    reference: 'https://developer.ro.am/docs/integrations/mcp',
    type: 'streamableHttp',
    baseUrl: 'https://api.ro.am/mcp',
    toolSettings: requireApproval(roamManualApprovalTools),
    isActive: false,
    provider: 'Roam',
    installSource: 'builtin',
    isTrusted: true
  },
  {
    name: BuiltinMcpServerNames.markdownregistry,
    reference: 'https://markdownregistry.com/mcp/registry',
    type: 'streamableHttp',
    baseUrl: 'https://markdownregistry.com/mcp/registry',
    toolSettings: requireApproval(markdownregistryManualApprovalTools),
    isActive: false,
    provider: 'Markdown Registry',
    installSource: 'builtin',
    isTrusted: true
  },
  {
    name: BuiltinMcpServerNames.automatio,
    reference: 'https://automatio.ai/mcp',
    type: 'streamableHttp',
    baseUrl: 'https://automatio.ai/api/v1/mcp',
    toolSettings: requireApproval(automatioManualApprovalTools),
    isActive: false,
    provider: 'Automatio',
    installSource: 'builtin',
    isTrusted: true
  },
  {
    name: BuiltinMcpServerNames.brewser,
    reference: 'https://brewser.ai/install',
    type: 'streamableHttp',
    baseUrl: 'http://127.0.0.1:8080/mcp',
    toolSettings: requireApproval(brewserManualApprovalTools),
    isActive: false,
    provider: 'Brewser',
    installSource: 'builtin',
    isTrusted: true
  }
])

/** Presets that can run without user setup or a separately installed application. */
export const FEATURED_MCP_PRESETS = PRESET_MCP_SERVERS.filter(
  ({ name }) =>
    name === BuiltinMcpServerNames.sequentialThinking ||
    name === BuiltinMcpServerNames.fetch ||
    name === BuiltinMcpServerNames.python
)
