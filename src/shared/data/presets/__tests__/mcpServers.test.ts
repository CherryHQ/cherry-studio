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
