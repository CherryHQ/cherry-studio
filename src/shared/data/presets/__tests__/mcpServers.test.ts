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

  it('keeps Brewser opt-in on the local address and prompts before scripts, signed-in requests and files', () => {
    const server = preset(BuiltinMcpServerNames.brewser)!
    expect(server).toMatchObject({
      type: 'streamableHttp',
      baseUrl: 'http://127.0.0.1:8080/mcp',
      isActive: false
    })
    expect(server.headers).toBeUndefined()
    const installed = { ...server, id: 'brewser', isActive: true }
    for (const tool of ['page_evaluate', 'page_fetch', 'page_upload', 'upload_link']) {
      expect(resolveMcpSourceToolAccess(installed, { name: tool })).toEqual({ enabled: true, approval: 'prompt' })
    }
    for (const tool of ['space_create', 'page_navigate', 'page_snapshot', 'run_hand_off']) {
      expect(resolveMcpSourceToolAccess(installed, { name: tool })).toEqual({ enabled: true, approval: 'auto' })
    }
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

  it('keeps Automatio opt-in, sends no preset credentials and prompts before credits are spent or something is changed', () => {
    const server = preset(BuiltinMcpServerNames.automatio)!
    // The seeder writes this URL onto installed rows, so the exact endpoint is the contract.
    expect(server).toMatchObject({
      type: 'streamableHttp',
      baseUrl: 'https://automatio.ai/api/v1/mcp',
      isActive: false
    })
    expect(server.headers).toBeUndefined()
    const installed = { ...server, id: 'automatio', isActive: true }
    for (const tool of ['web_read_url', 'browse_web', 'run_task', 'publish_website', 'email_send', 'send_message']) {
      expect(resolveMcpSourceToolAccess(installed, { name: tool })).toEqual({ enabled: true, approval: 'prompt' })
    }
    for (const tool of ['get_browse_job', 'get_task', 'list_website_jobs', 'browser_batch_status', 'list_chats']) {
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

  it('keeps @cherry/roam opt-in and prompts before it sends, changes or deletes anything', () => {
    const server = preset(BuiltinMcpServerNames.roam)!
    expect(server).toMatchObject({ type: 'streamableHttp', baseUrl: 'https://api.ro.am/mcp', isActive: false })
    const installed = { ...server, id: 'roam', isActive: true }
    for (const tool of [
      'user_status_bubble_set',
      'points_send',
      'chat_post',
      'chat_delete',
      'reaction_add',
      'emoji_delete',
      'group_add',
      'meeting_prompt_reply',
      'meeting_share_link',
      'meeting_link_update',
      'calendar_event_create',
      'onair_guest_add',
      'folder_remove_members',
      'webhook_subscribe',
      'agents_files_delete'
    ]) {
      expect(resolveMcpSourceToolAccess(installed, { name: tool })).toEqual({ enabled: true, approval: 'prompt' })
    }
    for (const tool of ['meeting_transcript', 'chat_search', 'chat_draft', 'calendar_list']) {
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
