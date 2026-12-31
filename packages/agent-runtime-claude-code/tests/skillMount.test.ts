import { describe, expect, it, vi } from 'vitest'

import type { SkillMountHost } from '@cherrystudio/agent-runtime/stdio'

import { localClaudeOptions } from '../src/localLaunch'
import { claudeSkillMountAdapter } from '../src/skillMount'

describe('claudeSkillMountAdapter and localClaudeOptions', () => {
  it('writes .claude-plugin/plugin.json and returns claude-plugin mount path', async () => {
    const written: Array<{ relativePath: string; content: string }> = []
    const host: SkillMountHost = {
      stageSessionSkillsDir: vi.fn(async (_skills, subPath) => ({
        rootPath: `/data/agent/skill-mounts/sess1/${subPath}`,
        skillsPath: `/data/agent/skill-mounts/sess1/${subPath}`
      })),
      writeSessionFile: vi.fn(async (relativePath, content) => {
        written.push({ relativePath, content })
        return `/data/agent/skill-mounts/sess1/${relativePath}`
      })
    }

    const result = await claudeSkillMountAdapter.prepareSkillMount(
      {
        skills: [{ id: 's1', name: 'Demo', folderName: 'demo', description: 'd', directory: '/skills/demo' }],
        baseEnv: {},
        cwd: '/work',
        homeDir: '/home/u',
        platform: 'darwin',
        headless: false,
        digest: '0123456789abcdef'
      },
      host
    )

    expect(result).toEqual({
      kind: 'claude-plugin',
      pluginPath: '/data/agent/skill-mounts/sess1/claude-0123456789abcdef'
    })
    expect(host.stageSessionSkillsDir).toHaveBeenCalledWith(expect.any(Array), 'claude-0123456789abcdef/skills')
    expect(written).toHaveLength(1)
    expect(written[0]?.relativePath).toBe('claude-0123456789abcdef/.claude-plugin/plugin.json')
    expect(JSON.parse(written[0].content)).toEqual({ name: 'cherry-agent-skills' })
  })

  it('falls back to mcp-gateway when no skills are provided', async () => {
    const host: SkillMountHost = {
      stageSessionSkillsDir: vi.fn(),
      writeSessionFile: vi.fn()
    }
    const result = await claudeSkillMountAdapter.prepareSkillMount(
      {
        skills: [],
        baseEnv: {},
        cwd: '/work',
        homeDir: '/home/u',
        platform: 'darwin',
        headless: false,
        digest: '0000000000000000'
      },
      host
    )
    expect(result).toEqual({ kind: 'mcp-gateway', reason: 'no-skills' })
    expect(host.stageSessionSkillsDir).not.toHaveBeenCalled()
  })

  it('sets settingSources and plugins according to isolateProjectConfig', () => {
    const abort = new AbortController()
    const baseLaunch = {
      installation: { componentId: 'claude', path: '/bin/claude', source: 'path' },
      cwd: '/work',
      args: [],
      env: {}
    } as const

    const isolated = localClaudeOptions(baseLaunch, abort, undefined, {
      isolateProjectConfig: true,
      plugins: [{ type: 'local', path: '/plugins/skills' }]
    })
    expect(isolated.settingSources).toEqual([])
    expect(isolated.plugins).toEqual([{ type: 'local', path: '/plugins/skills' }])

    const interactive = localClaudeOptions(baseLaunch, abort, undefined, {
      isolateProjectConfig: false
    })
    expect(interactive.settingSources).toEqual(['user', 'project', 'local'])
    expect(interactive.plugins).toBeUndefined()
  })
})
