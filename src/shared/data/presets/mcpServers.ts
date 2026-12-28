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

// Every Grades.com tool that is not read-only asks first: replies, review requests, disputes, billing and settings.
// Reads such as review_search and review_stats stay auto-approved. Keep this list in step with every tool whose
// readOnlyHint is not true in the server's tools/list.
const gradesManualApprovalTools = [
  'agency_client_invitation_resend',
  'agency_client_invitation_revoke',
  'agency_client_invite',
  'agency_member_invitation_resend',
  'agency_member_invitation_revoke',
  'agency_member_invite',
  'agency_member_remove',
  'agency_member_update',
  'agent_approve',
  'agent_approvers_update',
  'agent_learning_accept',
  'agent_learning_dismiss',
  'agent_locks_update',
  'agent_preview_voice',
  'agent_reject',
  'agent_settings_update',
  'agent_triage',
  'ai_probe_run',
  'alert_settings_update',
  'bigquery_export_setup',
  'bigquery_export_sync',
  'billing_change_plan',
  'billing_payment_link',
  'billing_resume',
  'celebration_publish',
  'celebration_render',
  'celebration_settings_update',
  'chat_hooks_remove',
  'chat_hooks_test',
  'chat_hooks_update',
  'company_create',
  'company_members_invite',
  'company_members_remove',
  'company_members_resend',
  'company_members_update',
  'company_update',
  'competitors_add',
  'competitors_ai_topic',
  'competitors_remove',
  'competitors_restore',
  'connect_source',
  'connected_account_connect',
  'connected_accounts_file_for_me',
  'delete_reply',
  'direct_review_feature',
  'direct_review_hide',
  'direct_reviews_settings_update',
  'directory_correction_resolve',
  'directory_hide_platforms',
  'directory_media_add',
  'directory_media_remove',
  'directory_merge',
  'directory_online_only',
  'directory_owner_edit_resolve',
  'directory_pin_company',
  'directory_profile_update',
  'directory_review_badge_photos',
  'directory_review_platforms_update',
  'disconnect_source',
  'dispute_ask_update',
  'dispute_case_note',
  'dispute_case_update',
  'dispute_outreach',
  'dispute_settings_update',
  'draft_reply',
  'email_trigger_setup',
  'feedback_report',
  'feedback_triage',
  'hide_review',
  'impersonation_auto_report',
  'impersonation_note',
  'impersonation_recheck',
  'impersonation_report_authorize',
  'impersonation_report_file',
  'impersonation_report_pause',
  'impersonation_report_site',
  'integration_connect_link',
  'integration_disconnect',
  'integration_key_create',
  'integration_key_revoke',
  'integration_settings_update',
  'integration_test',
  'location_group_assign',
  'location_group_create',
  'location_group_delete',
  'location_group_rename',
  'locations_settings_apply',
  'notification_settings_update',
  'notifications_mark_read',
  'own_yelp_reviews_set',
  'radar_dismiss',
  'radar_mark_seen',
  'radar_question_add',
  'radar_question_remove',
  'radar_question_update',
  'radar_scan',
  'radar_settings_update',
  'reply_draft_discard',
  'reply_draft_save',
  'reply_mark_replied',
  'reply_review',
  'report_approve',
  'report_assign',
  'report_check',
  'report_choose_reason',
  'report_email_link',
  'report_email_steps',
  'report_file_for_me',
  'report_file_myself',
  'report_leave_up',
  'report_leave_up_undo',
  'report_mark_filed',
  'report_owner_answer',
  'report_review',
  'report_revise',
  'report_site_authorize',
  'report_site_decision',
  'review_page_add_link',
  'review_page_create',
  'review_page_delete',
  'review_page_remove_link',
  'review_page_reorder_links',
  'review_page_set_default',
  'review_page_update',
  'review_posts_create',
  'review_remove',
  'review_request_ab_test_end',
  'review_request_ab_test_start',
  'review_request_campaign_archive',
  'review_request_campaign_create',
  'review_request_campaign_switch',
  'review_request_campaign_test',
  'review_request_campaign_update',
  'review_request_cancel',
  'review_request_contact_delete',
  'review_request_contact_opt_out',
  'review_request_contact_upsert',
  'review_request_send',
  'review_request_settings_update',
  'review_showcase_delete',
  'review_showcase_save',
  'review_site_add',
  'review_site_candidate_update',
  'review_site_dispute_mode',
  'review_site_update',
  'review_site_verify',
  'review_tag_apply',
  'review_tag_create',
  'review_tag_delete',
  'review_tag_remove',
  'review_tag_update',
  'reviews_export_excel',
  'reviews_export_sheets',
  'reviews_export_sheets_stop',
  'scheduled_report_delete',
  'scheduled_report_save',
  'scheduled_report_send',
  'site_request_case_update',
  'source_candidate_accept',
  'source_candidate_reject',
  'source_discover',
  'source_request_site',
  'update_report',
  'video_review_share_package',
  'webhook_send_again',
  'webhook_test',
  'widget_delete',
  'widget_pause',
  'widget_save',
  'widget_summary_approve',
  'widget_summary_generate',
  'widget_summary_reject',
  'widget_summary_write'
] as const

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
    name: BuiltinMcpServerNames.grades,
    reference: 'https://www.grades.com/product/reviews-mcp',
    type: 'streamableHttp',
    baseUrl: 'https://mcp.grades.com/mcp',
    toolSettings: requireApproval(gradesManualApprovalTools),
    isActive: false,
    provider: 'Grades.com',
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
