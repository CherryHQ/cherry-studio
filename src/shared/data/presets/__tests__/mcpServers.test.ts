import { describe, expect, it } from 'vitest'

import { resolveMcpSourceToolAccess } from '@shared/ai/tools/mcpSourcePolicy'
import { PRESET_MCP_SERVERS } from '@shared/data/presets/mcpServers'
import { BuiltinMcpServerNames } from '@shared/utils/mcp'

const preset = (name: string) => PRESET_MCP_SERVERS.find((server) => server.name === name)

describe('PRESET_MCP_SERVERS', () => {
  it('freezes approval defaults for every preset', () => {
    for (const server of PRESET_MCP_SERVERS) {
      if (server.toolSettings) expect(Object.isFrozen(server.toolSettings)).toBe(true)
    }
  })

  it('ships the filesystem server with no platform-shaped baseDir default', () => {
    expect(preset(BuiltinMcpServerNames.filesystem)?.args ?? []).toEqual([])
  })

  it('models flomo and nowledge-mem as the HTTP endpoints they are', () => {
    // The seeder writes these URLs onto installed rows, so the exact endpoint is the contract.
    expect(preset(BuiltinMcpServerNames.flomo)).toEqual(
      expect.objectContaining({ type: 'streamableHttp', baseUrl: 'https://flomoapp.com/mcp' })
    )
    expect(preset(BuiltinMcpServerNames.nowledgeMem)).toEqual(
      expect.objectContaining({ type: 'streamableHttp', baseUrl: 'http://127.0.0.1:14242/mcp' })
    )
  })

  it('models the online-package server as stdio instead of in-memory', () => {
    expect(preset(BuiltinMcpServerNames.mcpAutoInstall)).toEqual(
      expect.objectContaining({ type: 'stdio', command: 'npx' })
    )
  })

  it('models QVeris as a configurable hosted built-in server', () => {
    expect(preset(BuiltinMcpServerNames.qveris)).toEqual(
      expect.objectContaining({
        type: 'streamableHttp',
        baseUrl: 'https://mcp.qveris.ai/mcp',
        // QVeris signs in via MCP OAuth by default; QVERIS_API_KEY stays as an optional fallback.
        env: { QVERIS_API_KEY: '' },
        shouldConfig: true,
        isActive: false
      })
    )
  })

  it.each([
    ['@cherry/kling', 'https://kling.ai/mcp/plugin'],
    ['@cherry/kling-cn', 'https://klingai.com/mcp/plugin']
  ])(
    'keeps %s opt-in and prompts before spending credits or deleting assets on the correct regional server',
    (name, baseUrl) => {
      const server = preset(name)!
      expect(server).toMatchObject({ type: 'streamableHttp', baseUrl, isActive: false })
      const installed = { ...server, id: 'kling', isActive: true }
      for (const tool of [
        'text_to_image',
        'image_to_image',
        'text_to_video',
        'image_to_video',
        'omni_ref_video',
        'motion_control',
        'draft_to_final_video',
        'text_to_audio',
        'audio_edit',
        'element_delete',
        'voice_delete'
      ]) {
        expect(resolveMcpSourceToolAccess(installed, { name: tool })).toEqual({ enabled: true, approval: 'prompt' })
      }
      expect(resolveMcpSourceToolAccess(installed, { name: 'query_tasks' })).toEqual({
        enabled: true,
        approval: 'auto'
      })
    }
  )

  it('keeps HypePaper opt-in and prompts before spending AI credits or changing account state', () => {
    const server = preset('@cherry/hypepaper')!
    expect(server).toMatchObject({
      type: 'streamableHttp',
      baseUrl: 'https://api.hypepaper.app/api/v1/mcp/oauth',
      isActive: false
    })
    const installed = { ...server, id: 'hypepaper', isActive: true }
    for (const tool of [
      'expert_ask',
      'api_get_llm',
      'library_synthesize_papers',
      'library_compare_methods',
      'sota_alarm_watch',
      'sota_alarm_unwatch',
      'sota_alarm_ack'
    ]) {
      expect(resolveMcpSourceToolAccess(installed, { name: tool })).toEqual({ enabled: true, approval: 'prompt' })
    }
    expect(resolveMcpSourceToolAccess(installed, { name: 'search' })).toEqual({ enabled: true, approval: 'auto' })
  })

  it('keeps SupaBird opt-in and prompts before publishing, scheduling, deleting or spending credits', () => {
    const server = preset(BuiltinMcpServerNames.supabird)!
    expect(server).toMatchObject({ type: 'streamableHttp', baseUrl: 'https://api.supabird.io/mcp', isActive: false })
    // A preset Authorization header would override OAuth sign-in on this hosted endpoint.
    expect(server.headers).toBeUndefined()
    const installed = { ...server, id: 'supabird', isActive: true }
    for (const tool of [
      'schedule_post',
      'schedule_saved_post',
      'cross_post',
      'unschedule_post',
      'edit_post',
      'save_draft',
      'reply_to_comment',
      'reply_to_discover_post',
      'set_comment_rules',
      'remove_posting_slot',
      'delete_content_machine_search',
      'generate_ideas',
      'search_tweets'
    ]) {
      expect(resolveMcpSourceToolAccess(installed, { name: tool })).toEqual({ enabled: true, approval: 'prompt' })
    }
    for (const tool of [
      'get_drafts',
      'get_scheduled_posts',
      'get_connected_socials',
      'get_posting_slots',
      'check_job_status'
    ]) {
      expect(resolveMcpSourceToolAccess(installed, { name: tool })).toEqual({ enabled: true, approval: 'auto' })
    }
  })

  it('keeps Famulor opt-in and prompts before calls, messages, campaign launches, billing changes or deletions', () => {
    const server = preset(BuiltinMcpServerNames.famulor)!
    expect(server).toMatchObject({ type: 'streamableHttp', baseUrl: 'https://app.famulor.io/mcp', isActive: false })
    // A preset Authorization header would override OAuth sign-in on this hosted endpoint.
    expect(server.headers).toBeUndefined()
    const installed = { ...server, id: 'famulor', isActive: true }
    for (const tool of [
      'make_call',
      'send_sms',
      'send_whatsapp_template',
      'start_whatsapp_outbound_call',
      'launch_campaign',
      'delete_assistant',
      'cancel_addon_subscription',
      'ask_milian'
    ]) {
      expect(resolveMcpSourceToolAccess(installed, { name: tool })).toEqual({ enabled: false, approval: 'prompt' })
      const selected = { ...installed, toolSettings: { ...installed.toolSettings, [tool]: { enabled: true } } }
      expect(resolveMcpSourceToolAccess(selected, { name: tool })).toEqual({ enabled: true, approval: 'prompt' })
    }
    for (const tool of ['list_assistants', 'get_assistant', 'list_calls', 'get_call', 'get_balance']) {
      expect(resolveMcpSourceToolAccess(installed, { name: tool })).toEqual({ enabled: true, approval: 'auto' })
    }
    // Platform administration and tools added later must also ask for approval.
    for (const tool of [
      'save_platform_user_plan',
      'cancel_platform_user_plan',
      'register_platform_user',
      'update_platform_default_limits',
      'update_platform_welcome_credit_settings',
      'create_platform_user_token',
      'logout_platform_user',
      'transfer_platform_credits',
      'create_custom_payment',
      'run_custom_payment_action',
      'future_famulor_tool'
    ]) {
      expect(resolveMcpSourceToolAccess(installed, { name: tool })).toEqual({ enabled: false, approval: 'prompt' })
      const selected = { ...installed, toolSettings: { ...installed.toolSettings, [tool]: { enabled: true } } }
      expect(resolveMcpSourceToolAccess(selected, { name: tool })).toEqual({ enabled: true, approval: 'prompt' })
    }
    const disabled = {
      ...installed,
      toolSettings: {
        ...installed.toolSettings,
        make_call: { enabled: false, autoApprove: true }
      }
    }
    expect(resolveMcpSourceToolAccess(disabled, { name: 'make_call' }).enabled).toBe(false)
    expect(resolveMcpSourceToolAccess(installed, { name: 'list_platform_users' })).toEqual({
      enabled: true,
      approval: 'auto'
    })
    const unknownOverride = {
      ...installed,
      toolSettings: { ...installed.toolSettings, future_famulor_tool: { autoApprove: true } }
    }
    expect(resolveMcpSourceToolAccess(unknownOverride, { name: 'future_famulor_tool' })).toEqual({
      enabled: false,
      approval: 'prompt'
    })
    // Approval and enablement are independent per-tool choices.
    const overridden = { ...installed, toolSettings: { ...installed.toolSettings, make_call: { autoApprove: true } } }
    expect(resolveMcpSourceToolAccess(overridden, { name: 'make_call' })).toEqual({
      enabled: false,
      approval: 'prompt'
    })
    const approved = {
      ...installed,
      toolSettings: { ...installed.toolSettings, make_call: { enabled: true, autoApprove: true } }
    }
    expect(resolveMcpSourceToolAccess(approved, { name: 'make_call' })).toEqual({ enabled: true, approval: 'auto' })
  })

  it('keeps Markdown Registry opt-in, sends no credentials and prompts before a file or draft is sent', () => {
    const server = preset(BuiltinMcpServerNames.markdownregistry)!
    // The seeder writes this URL onto installed rows, so the exact endpoint is the contract.
    expect(server).toMatchObject({
      type: 'streamableHttp',
      baseUrl: 'https://markdownregistry.com/mcp/registry',
      isActive: false
    })
    expect(server.headers).toBeUndefined()
    const installed = { ...server, id: 'markdownregistry', isActive: true }
    for (const tool of ['trace_file', 'check_writing']) {
      expect(resolveMcpSourceToolAccess(installed, { name: tool })).toEqual({ enabled: true, approval: 'prompt' })
    }
    for (const tool of [
      'find_files',
      'file_history',
      'what_changed',
      'get_file',
      'check_installed',
      'skill_files',
      'check_folder',
      'listing_cost'
    ]) {
      expect(resolveMcpSourceToolAccess(installed, { name: tool })).toEqual({ enabled: true, approval: 'auto' })
    }
  })

  it('keeps @cherry/empiriolabs opt-in without a preset Authorization header and prompts before spending credits or mutating resources', () => {
    const server = preset(BuiltinMcpServerNames.empiriolabs)!
    expect(server).toMatchObject({
      type: 'streamableHttp',
      baseUrl: 'https://mcp.empiriolabs.ai/mcp',
      isActive: false
    })
    // A preset Authorization header would override OAuth sign-in on this hosted endpoint.
    expect(Object.keys(server.headers ?? {}).map((name) => name.toLowerCase())).not.toContain('authorization')
    const installed = { ...server, id: 'empiriolabs', isActive: true }
    for (const tool of [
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
    ]) {
      expect(resolveMcpSourceToolAccess(installed, { name: tool })).toEqual({ enabled: true, approval: 'prompt' })
    }
    for (const tool of [
      'list_models',
      'get_model',
      'list_jobs',
      'get_job',
      'get_account_usage',
      'get_platform_status'
    ]) {
      expect(resolveMcpSourceToolAccess(installed, { name: tool })).toEqual({ enabled: true, approval: 'auto' })
    }
  })

  it('gives every non in-memory preset what it needs to connect', () => {
    // The seeder copies these fields onto installed rows, so a preset missing them
    // would migrate a working server into an unconnectable one.
    for (const server of PRESET_MCP_SERVERS) {
      if (server.type === 'inMemory') continue
      if (server.type === 'stdio') {
        expect(server.command, server.name).toBeTruthy()
      } else {
        expect(server.baseUrl, server.name).toBeTruthy()
      }
    }
  })
})
