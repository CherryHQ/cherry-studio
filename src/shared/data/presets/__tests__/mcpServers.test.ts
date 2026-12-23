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

  it('signs in to EvoLink with OAuth, stays opt-in and prompts before every tool that can spend the balance', () => {
    const server = preset(BuiltinMcpServerNames.evolink)!
    expect(server).toMatchObject({ type: 'streamableHttp', baseUrl: 'https://mcp.evolink.ai/mcp', isActive: false })
    // A preset Authorization header would replace the OAuth sign-in this endpoint expects.
    expect(Object.keys(server.headers ?? {}).map((name) => name.toLowerCase())).not.toContain('authorization')
    const installed = { ...server, id: 'evolink', isActive: true }
    for (const tool of [
      'generate_image',
      'generate_video',
      'generate_audio',
      'generate_workflow_media',
      'analyze_video',
      'ad_clone_generate',
      'ad_clone_resume',
      'ad_refresh_generate',
      'ad_refresh_resume'
    ]) {
      expect(resolveMcpSourceToolAccess(installed, { name: tool })).toEqual({ enabled: true, approval: 'prompt' })
    }
    for (const tool of ['search_models', 'estimate_cost', 'get_task', 'check_balance']) {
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
