import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { buildLaunchOverlay, reconcileLaunchOverlay } from '@main/ai/runtime/cli/launchOverlay'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'

import {
  buildLocalAgentSkillPromptAppendix,
  expandCustomLocalSkillPrompt,
  mountedSkillsDirectory,
  prepareLocalAgentSkillMount
} from '../localAgentSkillMount'

describe('prepareLocalAgentSkillMount', () => {
  let root: string
  let agentsDataRoot: string
  let homeDir: string
  let cherrySkillDir: string
  let overrideSkillDir: string

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cherry-skill-mount-'))
    agentsDataRoot = path.join(root, 'agents')
    homeDir = path.join(root, 'home')
    cherrySkillDir = path.join(root, 'cherry-skills', 'react-review')
    overrideSkillDir = path.join(root, 'cherry-skills', 'shared-skill')
    await fs.mkdir(cherrySkillDir, { recursive: true })
    await fs.mkdir(overrideSkillDir, { recursive: true })
    await fs.writeFile(path.join(cherrySkillDir, 'SKILL.md'), '# Cherry React Review', 'utf8')
    await fs.writeFile(path.join(overrideSkillDir, 'SKILL.md'), '# Cherry Override', 'utf8')
  })

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true })
  })

  it('returns none when no skills are attached', async () => {
    await expect(
      prepareLocalAgentSkillMount({
        agentId: 'agent-1',
        sessionId: 'empty',
        presetId: 'claude',
        baseEnv: {},
        skills: [],
        agentsDataRoot,
        homeDir
      })
    ).resolves.toEqual({ mode: 'none' })
    await expect(fs.stat(path.join(agentsDataRoot, 'agent-1', 'skill-mounts'))).rejects.toMatchObject({
      code: 'ENOENT'
    })
  })

  it('withdraws only links from the previous shared mount layout when resuming without skills', async () => {
    const mounts = path.join(agentsDataRoot, 'dispatch', 'skill-mounts')
    const old = path.join(mounts, 'claude-1234567890abcdef', 'skills')
    const sibling = path.join(mounts, 'other')
    for (const dir of [old, sibling]) {
      await fs.mkdir(dir, { recursive: true })
      await fs.symlink(cherrySkillDir, path.join(dir, 'review'), process.platform === 'win32' ? 'junction' : 'dir')
    }
    await fs.writeFile(path.join(old, 'keep.txt'), 'keep')
    await prepareLocalAgentSkillMount({
      agentId: 'dispatch',
      sessionId: 'first',
      presetId: 'claude',
      skills: [],
      baseEnv: {},
      agentsDataRoot,
      homeDir
    })
    await expect(fs.readdir(old)).resolves.toEqual(['keep.txt'])
    await expect(fs.readFile(path.join(sibling, 'review', 'SKILL.md'), 'utf8')).resolves.toBe('# Cherry React Review')
  })

  it('only skips an attached Claude skill when project discovery can actually load its local copy', async () => {
    const systemRoot = path.join(agentsDataRoot, 'system')
    const mount = async (cwd: string) => {
      const local = path.join(cwd, '.claude', 'skills', 'react-review')
      await fs.mkdir(local, { recursive: true })
      await fs.writeFile(path.join(local, 'SKILL.md'), '# Local version')
      vi.mocked(application.getPath).mockReturnValueOnce(systemRoot)
      return prepareLocalAgentSkillMount({
        agentId: 'agent-claude',
        sessionId: 'project',
        presetId: 'claude',
        baseEnv: {},
        skills: [
          { id: 's1', name: 'React Review', folderName: 'react-review', description: '', directory: cherrySkillDir }
        ],
        agentsDataRoot,
        homeDir,
        cwd
      })
    }

    expect((await mount(path.join(agentsDataRoot, 'system-project'))).mode).toBe('none')
    const managed = await mount(path.join(systemRoot, 'session'))
    expect(managed.mode).toBe('claude-plugin')
    if (managed.mode !== 'claude-plugin') return
    expect(await fs.readFile(path.join(managed.pluginPath, 'skills', 'react-review', 'SKILL.md'), 'utf8')).toBe(
      '# Cherry React Review'
    )
  })

  it('stages content-addressed Claude local plugin directories so concurrent sessions do not clobber symlinks', async () => {
    const first = await prepareLocalAgentSkillMount({
      agentId: 'agent-claude',
      sessionId: 'one',
      presetId: 'claude',
      baseEnv: {},
      skills: [
        {
          id: 's1',
          name: 'React Review',
          folderName: 'react-review',
          description: 'Review React code',
          directory: cherrySkillDir
        }
      ],
      agentsDataRoot,
      homeDir
    })
    const second = await prepareLocalAgentSkillMount({
      agentId: 'agent-claude',
      sessionId: 'two',
      presetId: 'claude',
      baseEnv: {},
      skills: [
        {
          id: 's2',
          name: 'Shared Skill',
          folderName: 'shared-skill',
          description: 'Override native skill',
          directory: overrideSkillDir
        }
      ],
      agentsDataRoot,
      homeDir
    })

    expect(first.mode).toBe('claude-plugin')
    expect(second.mode).toBe('claude-plugin')
    if (first.mode !== 'claude-plugin' || second.mode !== 'claude-plugin') return
    expect(first.pluginPath).not.toBe(second.pluginPath)

    const manifest = JSON.parse(await fs.readFile(path.join(first.pluginPath, '.claude-plugin', 'plugin.json'), 'utf8'))
    expect(manifest.name).toBe('cherry-agent-skills')
    expect(await fs.readdir(path.join(first.pluginPath, 'skills'))).toEqual(['react-review'])
    expect(await fs.readdir(path.join(second.pluginPath, 'skills'))).toEqual(['shared-skill'])
    expect(await fs.readFile(path.join(first.pluginPath, 'skills', 'react-review', 'SKILL.md'), 'utf8')).toBe(
      '# Cherry React Review'
    )
  })

  it.each(['claude', 'opencode', 'kilo'])(
    'withdraws %s skill files on replacement and detach without invalidating a concurrent session',
    async (presetId) => {
      const review = {
        id: 's1',
        name: 'Review',
        folderName: 'react-review',
        description: '',
        directory: cherrySkillDir
      }
      const other = {
        id: 's2',
        name: 'Shared',
        folderName: 'shared-skill',
        description: '',
        directory: overrideSkillDir
      }
      const mount = (sessionId: string, skills: (typeof review)[]) =>
        prepareLocalAgentSkillMount({
          agentId: 'dispatch',
          presetId,
          sessionId,
          skills,
          baseEnv: {},
          agentsDataRoot,
          homeDir
        })
      const file = async (sessionId: string, skill: typeof review) => {
        const result = await mount(sessionId, [skill])
        const directory = mountedSkillsDirectory(result)
        if (!directory) throw new Error('Expected a native skill mount')
        return path.join(directory, skill.folderName, 'SKILL.md')
      }
      const oldFile = await file('first', review)
      const concurrentFile = await file('second', review)
      await expect(fs.readFile(oldFile, 'utf8')).resolves.toBe('# Cherry React Review')

      const newFile = await file('first', other)
      await expect(fs.readFile(oldFile, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(fs.readFile(newFile, 'utf8')).resolves.toBe('# Cherry Override')
      await expect(mount('first', [])).resolves.toEqual({ mode: 'none' })
      await expect(fs.readFile(newFile, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(fs.readFile(concurrentFile, 'utf8')).resolves.toBe('# Cherry React Review')
      await expect(fs.readFile(await file('first', review), 'utf8')).resolves.toBe('# Cherry React Review')
    }
  )

  it('produces declarative CODEX_HOME overlay links that materialize cleanly via buildLaunchOverlay with Cherry override precedence', async () => {
    const realCodexHome = path.join(homeDir, '.codex')
    const nativeSharedSkill = path.join(realCodexHome, 'skills', 'shared-skill')
    const nativeOnlySkill = path.join(realCodexHome, 'skills', 'native-only')
    await fs.mkdir(nativeSharedSkill, { recursive: true })
    await fs.mkdir(nativeOnlySkill, { recursive: true })
    await fs.writeFile(path.join(realCodexHome, 'auth.json'), '{"token":"abc"}', 'utf8')
    await fs.writeFile(path.join(nativeSharedSkill, 'SKILL.md'), '# Native Shared', 'utf8')
    await fs.writeFile(path.join(nativeOnlySkill, 'SKILL.md'), '# Native Only', 'utf8')

    const result = await prepareLocalAgentSkillMount({
      agentId: 'agent-codex',
      sessionId: 'codex',
      presetId: 'codex',
      baseEnv: {},
      skills: [
        {
          id: 's1',
          name: 'React Review',
          folderName: 'react-review',
          description: 'Review React code',
          directory: cherrySkillDir
        },
        {
          id: 's2',
          name: 'Shared Skill',
          folderName: 'shared-skill',
          description: 'Override native skill',
          directory: overrideSkillDir
        }
      ],
      agentsDataRoot,
      homeDir
    })

    expect(result).toEqual({
      mode: 'home-overlay',
      envVar: 'CODEX_HOME',
      realHome: realCodexHome,
      links: [
        { relativePath: path.join('skills', 'react-review'), targetPath: cherrySkillDir, directory: true },
        { relativePath: path.join('skills', 'shared-skill'), targetPath: overrideSkillDir, directory: true }
      ]
    })
    if (result.mode !== 'home-overlay') return

    const overlayDir = path.join(root, 'launch-overlay-1')
    const overlayHome = await buildLaunchOverlay(overlayDir, result.realHome, [], result.links)
    expect(await fs.readFile(path.join(overlayHome, 'auth.json'), 'utf8')).toBe('{"token":"abc"}')
    expect(await fs.readFile(path.join(overlayHome, 'skills', 'native-only', 'SKILL.md'), 'utf8')).toBe('# Native Only')
    expect(await fs.readFile(path.join(overlayHome, 'skills', 'react-review', 'SKILL.md'), 'utf8')).toBe(
      '# Cherry React Review'
    )
    expect(await fs.readFile(path.join(overlayHome, 'skills', 'shared-skill', 'SKILL.md'), 'utf8')).toBe(
      '# Cherry Override'
    )

    const message = {
      data: { parts: [{ type: 'text', text: '/skill:shared-skill run' }] }
    } as AgentSessionMessageEntity
    const expanded = await expandCustomLocalSkillPrompt(
      message,
      [{ id: 's2', name: 'Shared Skill', folderName: 'shared-skill', description: '', directory: overrideSkillDir }],
      false,
      mountedSkillsDirectory(result, { CODEX_HOME: overlayHome })
    )
    const mountedFile = path.join(overlayHome, 'skills', 'shared-skill', 'SKILL.md')
    expect(expanded.data.parts?.[0]).toMatchObject({ text: expect.stringContaining(JSON.stringify(mountedFile)) })
    await reconcileLaunchOverlay(overlayDir)
    await expect(fs.readFile(mountedFile)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await fs.readFile(path.join(realCodexHome, 'skills', 'shared-skill', 'SKILL.md'), 'utf8')).toBe(
      '# Native Shared'
    )
  })

  it('falls back to MCP skills bridge for presets without a native skillMount spec', async () => {
    const result = await prepareLocalAgentSkillMount({
      agentId: 'agent-acp',
      sessionId: 'acp',
      presetId: 'devin',
      baseEnv: {},
      skills: [
        {
          id: 's1',
          name: 'React Review',
          folderName: 'react-review',
          description: 'Review React code',
          directory: cherrySkillDir
        }
      ],
      agentsDataRoot,
      homeDir
    })
    expect(result).toEqual({ mode: 'fallback', reason: 'no-native-mount-spec' })

    const appendix = buildLocalAgentSkillPromptAppendix([
      {
        id: 's1',
        name: 'React Review',
        folderName: 'react-review',
        description: 'Review React code',
        directory: cherrySkillDir
      }
    ])
    expect(appendix).toContain('<attached_skills>')
    expect(appendix).toContain('cherry_skills')
    expect(appendix).toContain('React Review')
  })

  it('expands slash commands and composer skill chips for bridge and native modes and skips unmatched skills', async () => {
    const attached = [
      {
        id: 's1',
        name: 'React Review',
        folderName: 'react-review',
        description: 'Review React code',
        directory: cherrySkillDir
      }
    ]
    const makeMessage = (text: string, metadata?: Record<string, unknown>) =>
      ({
        id: 'm1',
        role: 'user',
        data: { parts: [{ type: 'text', text, ...(metadata ? { providerMetadata: metadata } : {}) }] }
      }) as unknown as AgentSessionMessageEntity

    const firstText = (message: AgentSessionMessageEntity) => {
      const part = message.data.parts?.[0]
      if (!part || part.type !== 'text') throw new Error('Expected text part')
      return part.text
    }

    const slashBridge = await expandCustomLocalSkillPrompt(
      makeMessage('/skill:react-review check hooks'),
      attached,
      true
    )
    expect(firstText(slashBridge)).toContain('`cherry_skills` MCP server')
    expect(firstText(slashBridge)).toContain('"react-review"')
    expect(firstText(slashBridge)).toContain('check hooks')

    const mounted = path.join(root, 'overlay', 'skills')
    await fs.mkdir(mounted, { recursive: true })
    await fs.symlink(
      cherrySkillDir,
      path.join(mounted, 'react-review'),
      process.platform === 'win32' ? 'junction' : 'dir'
    )
    const mountedFile = JSON.stringify(path.join(mounted, 'react-review', 'SKILL.md'))
    const slashNative = await expandCustomLocalSkillPrompt(
      makeMessage('/skill:react-review check hooks'),
      attached,
      false,
      mounted
    )
    expect.soft(firstText(slashNative)).toContain(mountedFile)
    expect(firstText(slashNative)).toContain('check hooks')

    const chipMessage = makeMessage('Use /react-review here', {
      cherry: {
        composer: {
          version: 1,
          tokens: [
            {
              index: 0,
              kind: 'skill',
              id: 'skill:react-review',
              label: 'React Review',
              promptText: '/react-review',
              textOffset: 4
            }
          ]
        }
      }
    })
    const chipBridge = await expandCustomLocalSkillPrompt(chipMessage, attached, true)
    expect(firstText(chipBridge)).toContain('`cherry_skills` MCP server')
    expect(firstText(chipBridge)).toContain('Use ')
    expect(firstText(chipBridge)).toContain(' here')

    const chipNative = await expandCustomLocalSkillPrompt(chipMessage, attached, false, mounted)
    expect(firstText(chipNative)).toContain(mountedFile)
    expect(firstText(chipNative)).not.toContain(JSON.stringify(path.join(cherrySkillDir, 'SKILL.md')))

    const unmatched = makeMessage('/skill:workspace-only run')
    await expect(expandCustomLocalSkillPrompt(unmatched, attached, true)).resolves.toBe(unmatched)
  })

  it.each([
    { presetId: 'opencode', envVar: 'OPENCODE_CONFIG_CONTENT' },
    { presetId: 'kilo', envVar: 'KILO_CONFIG_CONTENT' }
  ] as const)(
    'stages content-addressed config-content skill directories and merges $envVar paths without losing JSONC config',
    async ({ presetId, envVar }) => {
      const first = await prepareLocalAgentSkillMount({
        agentId: `agent-${presetId}`,
        sessionId: 'first',
        presetId,
        baseEnv: {
          [envVar]:
            '{ // existing user override\n"share": "disabled", "skills": { "urls": ["https://example.com/skills"], "paths": ["/team/skills"], }, }'
        },
        skills: [
          {
            id: 's1',
            name: 'React Review',
            folderName: 'react-review',
            description: 'Review React code',
            directory: cherrySkillDir
          }
        ],
        agentsDataRoot,
        homeDir
      })

      expect(first.mode).toBe('config-content')
      if (first.mode !== 'config-content') return
      expect(await fs.readdir(first.skillsDir)).toEqual(['react-review'])
      expect(await fs.readFile(path.join(first.skillsDir, 'react-review', 'SKILL.md'), 'utf8')).toBe(
        '# Cherry React Review'
      )
      expect(JSON.parse(first.envOverrides[envVar])).toEqual({
        share: 'disabled',
        skills: {
          urls: ['https://example.com/skills'],
          paths: ['/team/skills', first.skillsDir]
        }
      })

      // Idempotent merge avoids duplicating skillsDir, while a different skill set gets a distinct digest directory.
      const repeated = await prepareLocalAgentSkillMount({
        agentId: `agent-${presetId}`,
        sessionId: 'first',
        presetId,
        baseEnv: first.envOverrides,
        skills: [
          {
            id: 's1',
            name: 'React Review',
            folderName: 'react-review',
            description: 'Review React code',
            directory: cherrySkillDir
          }
        ],
        agentsDataRoot,
        homeDir
      })
      expect(repeated.mode).toBe('config-content')
      if (repeated.mode !== 'config-content') return
      expect(repeated.skillsDir).toBe(first.skillsDir)
      expect(JSON.parse(repeated.envOverrides[envVar]).skills.paths).toEqual(['/team/skills', first.skillsDir])

      const distinct = await prepareLocalAgentSkillMount({
        agentId: `agent-${presetId}`,
        sessionId: 'second',
        presetId,
        baseEnv: {},
        skills: [
          {
            id: 's2',
            name: 'Shared Skill',
            folderName: 'shared-skill',
            description: 'Override native skill',
            directory: overrideSkillDir
          }
        ],
        agentsDataRoot,
        homeDir
      })
      expect(distinct.mode).toBe('config-content')
      if (distinct.mode !== 'config-content') return
      expect(distinct.skillsDir).not.toBe(first.skillsDir)
      expect(await fs.readdir(first.skillsDir)).toEqual(['react-review'])
      expect(await fs.readdir(distinct.skillsDir)).toEqual(['shared-skill'])
    }
  )

  it('falls back cleanly when existing OPENCODE_CONFIG_CONTENT is invalid JSON', async () => {
    const result = await prepareLocalAgentSkillMount({
      agentId: 'agent-oc-bad',
      sessionId: 'invalid',
      presetId: 'opencode',
      baseEnv: { OPENCODE_CONFIG_CONTENT: '{not valid json' },
      skills: [
        {
          id: 's1',
          name: 'React Review',
          folderName: 'react-review',
          description: 'Review React code',
          directory: cherrySkillDir
        }
      ],
      agentsDataRoot,
      homeDir
    })
    expect(result).toEqual({ mode: 'fallback', reason: 'invalid-existing-config-content' })
  })

  it.each([
    { presetId: 'qwen', envVar: 'QWEN_HOME', homeSegs: ['.qwen'], platform: 'darwin' as const },
    { presetId: 'kimi', envVar: 'KIMI_CODE_HOME', homeSegs: ['.kimi-code'], platform: 'darwin' as const },
    { presetId: 'copilot', envVar: 'COPILOT_HOME', homeSegs: ['.copilot'], platform: 'darwin' as const },
    { presetId: 'pi-acp', envVar: 'PI_CODING_AGENT_DIR', homeSegs: ['.pi', 'agent'], platform: 'darwin' as const },
    { presetId: 'omp', envVar: 'PI_CODING_AGENT_DIR', homeSegs: ['.omp', 'agent'], platform: 'darwin' as const },
    { presetId: 'mistral-vibe', envVar: 'VIBE_HOME', homeSegs: ['.vibe'], platform: 'darwin' as const },
    {
      presetId: 'codebuddy-code',
      envVar: 'CODEBUDDY_CONFIG_DIR',
      homeSegs: ['.codebuddy'],
      platform: 'darwin' as const
    },
    { presetId: 'zcode', envVar: 'ZCODE_HOME', homeSegs: ['.zcode'], platform: 'darwin' as const },
    { presetId: 'grok-build', envVar: 'GROK_HOME', homeSegs: ['.grok'], platform: 'darwin' as const },
    { presetId: 'hermes', envVar: 'HERMES_HOME', homeSegs: ['.hermes'], platform: 'darwin' as const },
    { presetId: 'hermes', envVar: 'HERMES_HOME', homeSegs: ['AppData', 'Local', 'hermes'], platform: 'win32' as const }
  ])(
    'produces declarative home-overlay links for $presetId ($platform) via $envVar and materializes via buildLaunchOverlay',
    async ({ presetId, envVar, homeSegs, platform }) => {
      const realHome = path.join(homeDir, ...homeSegs)
      const nativeSkill = path.join(realHome, 'skills', 'native-skill')
      await fs.mkdir(nativeSkill, { recursive: true })
      await fs.writeFile(path.join(nativeSkill, 'SKILL.md'), '# Native', 'utf8')
      await fs.writeFile(path.join(realHome, 'settings.json'), '{"ok":true}', 'utf8')

      const result = await prepareLocalAgentSkillMount({
        agentId: `agent-${presetId}-${platform}`,
        sessionId: 'home',
        presetId,
        baseEnv: {},
        skills: [
          {
            id: 's1',
            name: 'React Review',
            folderName: 'react-review',
            description: 'Review React code',
            directory: cherrySkillDir
          }
        ],
        agentsDataRoot,
        homeDir,
        platform
      })

      expect(result).toEqual({
        mode: 'home-overlay',
        envVar,
        realHome,
        links: [{ relativePath: path.join('skills', 'react-review'), targetPath: cherrySkillDir, directory: true }]
      })
      if (result.mode !== 'home-overlay') return

      const overlayDir = path.join(root, `overlay-${presetId}-${platform}`)
      const overlayHome = await buildLaunchOverlay(overlayDir, result.realHome, [], result.links)
      expect(await fs.readFile(path.join(overlayHome, 'settings.json'), 'utf8')).toBe('{"ok":true}')
      expect(await fs.readFile(path.join(overlayHome, 'skills', 'native-skill', 'SKILL.md'), 'utf8')).toBe('# Native')
      expect(await fs.readFile(path.join(overlayHome, 'skills', 'react-review', 'SKILL.md'), 'utf8')).toBe(
        '# Cherry React Review'
      )
      await reconcileLaunchOverlay(overlayDir)
    }
  )

  it('falls back when OMP uses a named profile and honors PI_CONFIG_DIR when default profile is active', async () => {
    const ompNamed = await prepareLocalAgentSkillMount({
      agentId: 'agent-omp-named',
      sessionId: 'named',
      presetId: 'omp',
      baseEnv: { OMP_PROFILE: 'work' },
      skills: [
        {
          id: 's1',
          name: 'React Review',
          folderName: 'react-review',
          description: 'Review React code',
          directory: cherrySkillDir
        }
      ],
      agentsDataRoot,
      homeDir
    })
    expect(ompNamed).toEqual({ mode: 'fallback', reason: 'omp-named-profile' })

    const customPiRoot = path.join(root, 'custom-pi-config')
    const ompParentDir = await prepareLocalAgentSkillMount({
      agentId: 'agent-omp-config-dir',
      sessionId: 'config',
      presetId: 'omp',
      baseEnv: { OMP_PROFILE: 'default', PI_CONFIG_DIR: customPiRoot },
      skills: [
        {
          id: 's1',
          name: 'React Review',
          folderName: 'react-review',
          description: 'Review React code',
          directory: cherrySkillDir
        }
      ],
      agentsDataRoot,
      homeDir
    })
    expect(ompParentDir).toEqual({
      mode: 'home-overlay',
      envVar: 'PI_CODING_AGENT_DIR',
      realHome: path.join(customPiRoot, 'agent'),
      links: [{ relativePath: path.join('skills', 'react-review'), targetPath: cherrySkillDir, directory: true }]
    })
  })
})
