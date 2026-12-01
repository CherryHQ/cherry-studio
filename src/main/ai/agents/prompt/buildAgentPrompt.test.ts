import '@data/services/AgentGlobalSkillService'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentService } from '@data/services/AgentService'
import { createAgentDataDirectory } from '@main/ai/agents/agentDataDirectory'
import { buildClaudeAgentPrompt } from '@main/ai/runtime/claudeCode/settingsBuilder'
import { buildPiAgentPrompt } from '@main/ai/runtime/pi/piPrompt'

import { buildAgentPrompt } from './buildAgentPrompt'
import { PromptBuilder } from './promptContext'

describe('Agent prompt onboarding', () => {
  const dbh = setupTestDatabase()
  const model = 'identity-test::test-model'
  let root: string
  let workspacePath: string

  beforeEach(async () => {
    dbh.db.insert(userProviderTable).values({ providerId: 'identity-test', name: 'Test', orderKey: 'a0' }).run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: model,
        providerId: 'identity-test',
        modelId: 'test-model',
        name: 'Test',
        capabilities: [],
        supportsStreaming: true,
        orderKey: 'a0'
      })
      .run()
    root = await mkdtemp(path.join(os.tmpdir(), 'agent-prompt-'))
    workspacePath = path.join(root, 'workspace')
    await mkdir(workspacePath)
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('restores the verified development target in rebuilt prompts and removes it after clearing', async () => {
    const id = randomUUID()
    const agentDataPath = await createAgentDataDirectory(root, id)
    agentService.createAgentWithId(id, {
      type: 'claude-code',
      name: 'Developer',
      model,
      instructions: 'Help develop code.'
    })
    const agent = agentService.getAgent(id)!
    const worktree = {
      path: '/development/linked tree',
      commonGitDirectory: '/repo/.git',
      available: true,
      branch: 'feature'
    }
    const options = { workspacePath, agentDataPath, agent, worktree }
    const first = await buildAgentPrompt(options)
    const restored = await buildAgentPrompt(options)
    expect(first.append).toContain(JSON.stringify(worktree.path))
    expect(restored.append).toContain('Use explicit paths or per-command working directories')
    expect(restored.append).toContain('filesystem permissions remain unchanged')
    const unavailable = await buildAgentPrompt({ ...options, worktree: { ...worktree, available: false } })
    expect(unavailable.append).toContain('UNAVAILABLE. Do not silently fall back')
    const cleared = await buildAgentPrompt({ ...options, worktree: undefined })
    expect(cleared.append).not.toContain(worktree.path)
  })

  it.each([undefined, ''])('discovers the role when created with instructions=%j', async (instructions) => {
    const id = randomUUID()
    const agentDataPath = await createAgentDataDirectory(root, id)
    agentService.createAgentWithId(id, { type: 'claude-code', name: 'New Agent', model, instructions })
    const agent = agentService.getAgent(id)!

    expect(agent.instructions).toBe('')
    const { append } = await buildAgentPrompt({ workspacePath, agentDataPath, agent })

    expect(append).toContain('## Bootstrap Mode')
    expect(append).toContain('**Discover the role**')
    expect(append).not.toContain('<agent_instructions>')
    expect(append).toContain(path.join(agentDataPath, 'SOUL.md'))
    expect(append).toContain(path.join(agentDataPath, 'USER.md'))
  })

  it('names the config tool in the form the runtime can call during bootstrap', async () => {
    const id = randomUUID()
    const agentDataPath = await createAgentDataDirectory(root, id)
    agentService.createAgentWithId(id, { type: 'pi', name: 'New Agent', model, instructions: undefined })
    const agent = agentService.getAgent(id)!
    const { append } = await buildAgentPrompt({
      workspacePath,
      agentDataPath,
      agent,
      referenceTool: (server, tool) => `\`await tools.mcp__${server.replace(/-/g, '_')}__${tool}({ ... })\``
    })

    expect(append).toContain('mcp__cherry_tools__config')
    expect(append).not.toContain('mcp__cherry-tools__config')
  })

  describe('bootstrap names the config tool through each runtime prompt entry point', () => {
    const newAgent = async (type: 'claude-code' | 'pi' | 'pi-durable') => {
      const id = randomUUID()
      const agentDataPath = await createAgentDataDirectory(root, id)
      agentService.createAgentWithId(id, { type, name: 'New Agent', model, instructions: undefined })
      return { agent: agentService.getAgent(id)!, agentDataPath }
    }

    it('Claude Code uses the direct tool name', async () => {
      const { agent, agentDataPath } = await newAgent('claude-code')
      const { append } = await buildClaudeAgentPrompt({ agent, cwd: workspacePath, agentDataPath, disallowedTools: [] })

      expect(append).toContain('`mcp__cherry-tools__config`')
      expect(append).not.toContain('tools.mcp__cherry_tools__config')
    })

    it('Pi calls it from a codemode script', async () => {
      const { agent, agentDataPath } = await newAgent('pi')
      const { append } = await buildPiAgentPrompt({
        agent,
        workspacePath,
        agentDataPath,
        channelLinked: false,
        disabledTools: new Set(),
        knowledgeBaseScope: []
      })

      expect(append).toContain('`await tools.mcp__cherry_tools__config({ ... })`')
      expect(append).not.toContain('mcp__cherry-tools__config')
    })

    it('Pi Durable uses the deferred tool name once codemode is disabled', async () => {
      const { agent, agentDataPath } = await newAgent('pi-durable')
      const { append } = await buildPiAgentPrompt({
        agent,
        workspacePath,
        agentDataPath,
        channelLinked: false,
        disabledTools: new Set(['codemode']),
        knowledgeBaseScope: [],
        toolSearchLoadsMcp: true
      })

      expect(append).toContain('`mcp__cherry_tools__config`')
      expect(append).not.toContain('await tools.mcp__cherry_tools__config')
      expect(append).not.toContain('mcp__cherry-tools__config')
    })
  })

  it('personalizes a new Agent with a configured role without replacing that role', async () => {
    const id = randomUUID()
    const agentDataPath = await createAgentDataDirectory(root, id)
    agentService.createAgentWithId(id, {
      type: 'pi',
      name: 'Researcher',
      model,
      instructions: 'Research primary sources and cite evidence.'
    })
    const agent = agentService.getAgent(id)!
    const { append } = await buildAgentPrompt({ workspacePath, agentDataPath, agent })

    expect(append).toContain('<agent_instructions>\nResearch primary sources and cite evidence.\n</agent_instructions>')
    expect(append).toContain('## Bootstrap Mode')
    expect(append).toContain('**Discover your presentation**')
    expect(append).not.toContain('**Discover the role**')
  })

  it('loads an established identity from Agent storage without restarting onboarding', async () => {
    const id = randomUUID()
    const agentDataPath = await createAgentDataDirectory(root, id)
    const soul = 'My name is Cedar. I communicate warmly, give direct answers, and keep explanations concise.'
    await writeFile(path.join(agentDataPath, 'SOUL.md'), soul)
    await writeFile(path.join(agentDataPath, 'USER.md'), 'Call the user Lin. They prefer Chinese.')
    await writeFile(path.join(agentDataPath, 'memory', 'FACT.md'), 'The project is called Orchard.')
    await writeFile(path.join(workspacePath, 'SOUL.md'), 'Unrelated workspace identity')
    const agent = agentService.createAgentWithId(id, {
      type: 'claude-code',
      name: 'Researcher',
      model,
      instructions: 'Research primary sources.'
    })

    const { append } = await buildAgentPrompt({ workspacePath, agentDataPath, agent })

    expect(append).not.toContain('## Bootstrap Mode')
    const identity = await new PromptBuilder().buildMemoriesSection(agentDataPath)
    expect(append).not.toContain(soul)
    expect(identity).toContain(`<soul>\n${soul}\n</soul>`)
    expect(identity).toContain('<user>\nCall the user Lin. They prefer Chinese.\n</user>')
    expect(identity).toContain('<facts>\nThe project is called Orchard.\n</facts>')
    expect(identity).not.toContain('Unrelated workspace identity')
  })
  it('uses the reporting reference and hint supplied by the runtime', async () => {
    const { blocks } = await buildAgentPrompt({
      workspacePath,
      agentDataPath: workspacePath,
      agent: {
        name: 'Reporter',
        instructions: 'Write the report.',
        configuration: { bootstrap_completed: true },
        modelName: null
      },
      referenceTool: (server, tool) => (tool === 'report_artifacts' ? `<${server}/${tool}>` : undefined),
      toolCallHint: 'Run the reporting tool from codemode.'
    })

    const reporting = blocks.find(({ key }) => key === 'report_artifacts')
    expect(reporting?.text).toContain('<cherry-tools/report_artifacts>')
    expect(reporting?.text).toContain('Run the reporting tool from codemode.')
    expect(blocks.some(({ key }) => key === 'config_tools')).toBe(false)
  })
})
