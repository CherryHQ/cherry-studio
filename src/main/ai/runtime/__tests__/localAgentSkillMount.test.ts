import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { agentDataDirectoryPath } from '@main/ai/agents/agentDataDirectory'
import { connectInProcessMcpServer } from '@main/ai/mcp/gateway/providers/inProcessMcpProvider'
import {
  type AttachedLocalSkillDescriptor,
  createLocalAgentSkillsServer
} from '@main/ai/mcp/servers/localAgentSkillsServer'

import {
  hashSessionSkillMountDir,
  prepareLocalAgentSkillMount,
  removeSessionSkillMounts,
  sweepOrphanSkillMounts
} from '../localAgentSkillMount'

describe('localAgentSkillMount', () => {
  let root: string
  let skillDir: string
  let skill: AttachedLocalSkillDescriptor

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cherry-skill-mount-'))
    skillDir = path.join(root, 'source-skills', 'demo-skill')
    await fs.mkdir(skillDir, { recursive: true })
    await fs.writeFile(path.join(skillDir, 'SKILL.md'), '# Demo skill\n', 'utf8')
    skill = {
      id: 'skill-1',
      name: 'Demo Skill',
      folderName: 'demo-skill',
      description: 'Test skill',
      directory: skillDir
    }
  })

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true })
  })

  it('reads the selected folder even when an earlier skill has that name', async ({ onTestFinished }) => {
    const plugin = {
      ...skill,
      id: 'plugin',
      name: skill.folderName,
      folderName: 'tools--demo-skill',
      directory: path.join(root, 'plugin')
    }
    await fs.mkdir(plugin.directory)
    await fs.writeFile(path.join(plugin.directory, 'SKILL.md'), 'Plugin instructions')
    await fs.writeFile(path.join(plugin.directory, 'notes.md'), 'Plugin notes')
    await fs.writeFile(path.join(skillDir, 'notes.md'), 'Local notes')
    const { client, dispose } = await connectInProcessMcpServer('skills', () =>
      createLocalAgentSkillsServer([plugin, skill])
    )
    onTestFinished(dispose)

    const read = (name: string) => client.callTool({ name: 'read_skill', arguments: { name } })
    const local = await read(skill.folderName)
    expect(local).toMatchObject({ content: [{ text: expect.stringContaining('# Demo skill') }] })
    expect(await read(skill.name)).toEqual(local)
    expect(await read(plugin.folderName)).toMatchObject({
      content: [{ text: expect.stringContaining('Plugin instructions') }]
    })
    expect(
      await client.callTool({ name: 'read_skill_file', arguments: { name: skill.folderName, path: 'notes.md' } })
    ).toMatchObject({
      content: [{ text: 'Local notes' }]
    })
  })

  it('asks for a folder when multiple attached skills share a display name', async ({ onTestFinished }) => {
    const other = { ...skill, id: 'other', folderName: 'other--demo-skill' }
    const { client, dispose } = await connectInProcessMcpServer('skills', () =>
      createLocalAgentSkillsServer([skill, other])
    )
    onTestFinished(dispose)
    expect(await client.callTool({ name: 'read_skill', arguments: { name: skill.name } })).toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining('folderName') }]
    })
  })

  it('mounts Claude plugin symlinks while returning gateway fallback for all non-Claude runtimes', async () => {
    const agentsRoot = path.join(root, 'agents')
    const claudeMount = await prepareLocalAgentSkillMount({
      agentId: 'agent-1',
      sessionId: 'session-1',
      presetId: 'claude',
      skills: [skill],
      agentsDataRoot: agentsRoot
    })
    expect(claudeMount.mode).toBe('claude-plugin')
    if (claudeMount.mode !== 'claude-plugin') return

    const manifest = JSON.parse(
      await fs.readFile(path.join(claudeMount.pluginPath, '.claude-plugin', 'plugin.json'), 'utf8')
    )
    expect(manifest).toEqual({ name: 'cherry-agent-skills' })
    const linkStat = await fs.lstat(path.join(claudeMount.pluginPath, 'skills', 'demo-skill'))
    expect(linkStat.isSymbolicLink()).toBe(true)

    for (const presetId of ['codex', 'cursor', 'opencode', undefined]) {
      expect(
        await prepareLocalAgentSkillMount({
          agentId: 'agent-1',
          sessionId: 'session-1',
          presetId,
          skills: [skill],
          agentsDataRoot: agentsRoot
        })
      ).toEqual({ mode: 'fallback', reason: 'gateway-skills-provider' })
    }
  })

  it('removes deleted and orphan session mount trees without touching source skill files', async () => {
    const agentsRoot = path.join(root, 'agents')
    await prepareLocalAgentSkillMount({
      agentId: 'agent-1',
      sessionId: 'session-keep',
      presetId: 'claude',
      skills: [skill],
      agentsDataRoot: agentsRoot
    })
    await prepareLocalAgentSkillMount({
      agentId: 'agent-1',
      sessionId: 'session-orphan',
      presetId: 'claude',
      skills: [skill],
      agentsDataRoot: agentsRoot
    })
    await prepareLocalAgentSkillMount({
      agentId: 'agent-1',
      sessionId: 'session-deleted',
      presetId: 'claude',
      skills: [skill],
      agentsDataRoot: agentsRoot
    })

    await removeSessionSkillMounts('agent-1', 'session-deleted', agentsRoot)
    const removed = await sweepOrphanSkillMounts(agentsRoot, 'agent-1', ['session-keep'])
    expect(removed).toBe(1)

    const mountsDir = path.join(agentDataDirectoryPath(agentsRoot, 'agent-1'), 'skill-mounts')
    const remaining = await fs.readdir(mountsDir)
    expect(remaining).toEqual([hashSessionSkillMountDir('session-keep')])
    expect(await fs.readFile(path.join(skillDir, 'SKILL.md'), 'utf8')).toBe('# Demo skill\n')
  })

  it('spares freshly staged orphan mounts within the freshness gate while deleting aged orphans and confirmed deletes (F6)', async () => {
    const agentsRoot = path.join(root, 'agents')
    await prepareLocalAgentSkillMount({
      agentId: 'agent-1',
      sessionId: 'session-recent',
      presetId: 'claude',
      skills: [skill],
      agentsDataRoot: agentsRoot
    })
    await prepareLocalAgentSkillMount({
      agentId: 'agent-1',
      sessionId: 'session-stale',
      presetId: 'claude',
      skills: [skill],
      agentsDataRoot: agentsRoot
    })
    await prepareLocalAgentSkillMount({
      agentId: 'agent-1',
      sessionId: 'session-confirmed-delete',
      presetId: 'claude',
      skills: [skill],
      agentsDataRoot: agentsRoot
    })

    const mountsDir = path.join(agentDataDirectoryPath(agentsRoot, 'agent-1'), 'skill-mounts')
    const staleDir = path.join(mountsDir, hashSessionSkillMountDir('session-stale'))
    const now = Date.now()
    const tenMinutesAgo = new Date(now - 10 * 60 * 1000)
    const ageTree = async (target: string): Promise<void> => {
      const stat = await fs.lstat(target)
      if (stat.isSymbolicLink()) {
        await fs.lutimes(target, tenMinutesAgo, tenMinutesAgo)
        return
      }
      if (stat.isDirectory()) {
        for (const entry of await fs.readdir(target)) {
          await ageTree(path.join(target, entry))
        }
      }
      await fs.utimes(target, tenMinutesAgo, tenMinutesAgo)
    }
    await ageTree(staleDir)

    // Fresh orphan survives sweep, stale orphan is reclaimed.
    const removed = await sweepOrphanSkillMounts(agentsRoot, 'agent-1', [], {
      freshnessGateMs: 5 * 60 * 1000,
      now
    })
    expect(removed).toBe(1)
    expect((await fs.readdir(mountsDir)).sort()).toEqual(
      [hashSessionSkillMountDir('session-confirmed-delete'), hashSessionSkillMountDir('session-recent')].sort()
    )

    // Confirmed permanent deletion removes even a freshly staged mount immediately.
    await removeSessionSkillMounts('agent-1', 'session-confirmed-delete', agentsRoot)
    expect(await fs.readdir(mountsDir)).toEqual([hashSessionSkillMountDir('session-recent')])
  })
})
