import { mkdir, realpath, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { tempDir } from '@test-helpers/piTestSupport'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { application } from '@application'
import { buildSkillCommandPrompt } from '@cherrystudio/agent-runtime'
import { agentTable } from '@data/db/schemas/agent'
import { agentGlobalSkillTable } from '@data/db/schemas/agentGlobalSkill'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSkillTable } from '@data/db/schemas/agentSkill'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentService } from '@data/services/AgentService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { BUILTIN_AGENT_PLUGIN_NAME } from '@main/ai/agents/builtin/builtinAgentDefinition'
import { CHERRY_SUPPORT_AGENT_ID } from '@shared/ai/builtinAgent'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'
import type { CherryMessagePart } from '@shared/data/types/message'
import type { ComposerMessageToken } from '@shared/data/types/uiParts'

import { expandClaudeSkillChips } from '../skillChips'

const sessionId = 'claude-skill-session'
const prompt = 'Use the ask-matt skill. Help with this type.'

function chip(name: string, textOffset = 0, index = 0) {
  return {
    id: `skill:${name}`,
    kind: 'skill',
    label: 'Display name',
    promptText: `Use the ${name} skill.`,
    index,
    textOffset
  } satisfies ComposerMessageToken
}

function textPart(text: string, ...tokens: ReturnType<typeof chip>[]): CherryMessagePart {
  return tokens.length
    ? { type: 'text', text, providerMetadata: { cherry: { composer: { version: 1, tokens } } } }
    : { type: 'text', text }
}

function save(...parts: CherryMessagePart[]) {
  return messages.saveMessage({ sessionId, message: { role: 'user', status: 'success', data: { parts } } })
}

function textOf(message: AgentSessionMessageEntity, index = 0) {
  const part = message.data.parts?.[index]
  expect(part?.type).toBe('text')
  return part?.type === 'text' ? part.text : undefined
}

async function writeSkill(root: string, folderName: string, name = folderName, userOnly: boolean | string = true) {
  const dir = path.join(root, folderName)
  await mkdir(dir, { recursive: true })
  const descriptor = path.join(dir, 'SKILL.md')
  await writeFile(
    descriptor,
    `---\nname: ${name}\ndescription: Test skill.\ndisable-model-invocation: ${userOnly}\n---\nInstructions.\n`
  )
  return descriptor
}

describe('expandClaudeSkillChips', () => {
  const dbh = setupTestDatabase()
  let agentId: string
  let root: string
  let workspace: string
  let managed: string

  beforeEach(async () => {
    root = await realpath(tempDir('claude-skill-chips'))
    workspace = path.join(root, 'workspace')
    managed = path.join(root, 'managed')
    vi.mocked(application.getPath).mockImplementation((key, file) => {
      const dir = key === 'feature.agents.skills' ? managed : path.join(root, key)
      return file ? path.join(dir, file) : dir
    })
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'workspace', name: 'Test', path: workspace, type: 'user', orderKey: 'a0' })
      .run()
  })

  function session(type: AgentEntity['type'], configuration?: AgentEntity['configuration']) {
    const role = configuration?.builtin_role
    agentId =
      role === 'support' ? CHERRY_SUPPORT_AGENT_ID : role === 'assistant' ? 'cherry-assistant' : 'claude-skill-agent'
    dbh.db
      .insert(agentTable)
      .values({ id: agentId, type, name: 'Test', instructions: '', configuration, orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: sessionId, agentId, workspaceId: 'workspace', name: 'Test', orderKey: 'a0' })
      .run()
  }

  async function managedSkill(folderName: string, userOnly: boolean | string = true, isEnabled = true) {
    const descriptor = await writeSkill(managed, folderName, folderName, userOnly)
    dbh.db
      .insert(agentGlobalSkillTable)
      .values({ id: folderName, folderName, name: folderName, source: 'local', isEnabled: true, contentHash: 'test' })
      .run()
    dbh.db.insert(agentSkillTable).values({ agentId, skillId: folderName, isEnabled }).run()
    return descriptor
  }

  async function setupBuiltinPlugin(builtinDirName: string, skillNames: string[]) {
    const builtin = path.join(root, 'feature.agents.builtin')
    const roleDir = path.join(builtin, builtinDirName)
    const pluginDir = path.join(builtin, 'cherry-assistant', '.claude')
    await mkdir(roleDir, { recursive: true })
    await writeFile(path.join(roleDir, 'agent.json'), JSON.stringify({ skills: skillNames }))
    await mkdir(path.join(pluginDir, '.claude-plugin'), { recursive: true })
    await writeFile(
      path.join(pluginDir, '.claude-plugin', 'plugin.json'),
      JSON.stringify({ name: BUILTIN_AGENT_PLUGIN_NAME })
    )
    return pluginDir
  }

  it('expands the explicit Claude selection and keeps identical prose without a chip', async () => {
    session('claude-code')
    const descriptor = await writeSkill(path.join(workspace, '.claude', 'skills'), 'ask-matt', 'another-name')
    const selected = save(textPart(prompt, chip('ask-matt')))
    const plain = save(textPart(prompt))
    expect(textOf(await expandClaudeSkillChips(sessionId, selected, ['ask-matt']))).toBe(
      `${buildSkillCommandPrompt(descriptor, '')} Help with this type.`
    )
    expect(await expandClaudeSkillChips(sessionId, plain, ['ask-matt'])).toBe(plain)
  })

  it('passes a typed Claude skill command through without looking up the session or agent', async () => {
    session('claude-code')
    const text = '/skill:ask-matt Explain this type.'
    const inputs = [
      save(textPart(text)),
      save(textPart(text, { ...chip('ask-matt'), id: 'skill:/ask-matt', promptText: '/ask-matt' }))
    ]
    const getSession = vi.spyOn(agentSessionService, 'getById')
    const getAgent = vi.spyOn(agentService, 'getAgent')
    onTestFinished(() => {
      getSession.mockRestore()
      getAgent.mockRestore()
    })

    for (const input of inputs) {
      const result = await expandClaudeSkillChips(sessionId, input, ['ask-matt'])
      expect(result).toBe(input)
      expect(textOf(result)).toBe(text)
      expect(getSession).not.toHaveBeenCalled()
      expect(getAgent).not.toHaveBeenCalled()
    }
  })

  it('applies the open Claude whitelist and keeps ordinary or unauthorized skills as prose', async () => {
    session('claude-code')
    const skills = path.join(workspace, '.claude', 'skills')
    const descriptor = await writeSkill(skills, 'ask-matt')
    await writeSkill(skills, 'ordinary', 'ordinary', false)
    const selected = save(textPart(prompt, chip('ask-matt')))
    const ordinary = save(textPart('Use the ordinary skill.', chip('ordinary')))
    for (const allowedSkillNames of [undefined, [], [`${BUILTIN_AGENT_PLUGIN_NAME}:ask-matt`]]) {
      expect(await expandClaudeSkillChips(sessionId, selected, allowedSkillNames)).toBe(selected)
    }
    expect(textOf(await expandClaudeSkillChips(sessionId, selected, 'all'))).toContain(JSON.stringify(descriptor))
    expect(await expandClaudeSkillChips(sessionId, ordinary, 'all')).toBe(ordinary)
    const unknown = save(textPart('Use the unknown skill.', chip('unknown')))
    expect(await expandClaudeSkillChips(sessionId, unknown, 'all')).toBe(unknown)
  })

  it('resolves sealed Claude selections only through the role bundle and qualified whitelist', async () => {
    session('claude-code', { builtin_role: 'support' })
    const pluginDir = await setupBuiltinPlugin('cherry-support', ['ask-matt'])
    const descriptor = await writeSkill(path.join(pluginDir, 'skills'), 'ask-matt')
    await managedSkill('ask-matt')
    await writeSkill(path.join(workspace, '.claude', 'skills'), 'ask-matt')
    await writeSkill(path.join(workspace, '.claude', 'skills'), 'external')
    const input = save(textPart(prompt, chip('ask-matt')), textPart('Use the external skill.', chip('external')))
    const result = await expandClaudeSkillChips(sessionId, input, [
      `${BUILTIN_AGENT_PLUGIN_NAME}:ask-matt`,
      `${BUILTIN_AGENT_PLUGIN_NAME}:external`
    ])
    expect(textOf(result)).toContain(JSON.stringify(descriptor))
    expect(result.data.parts?.[1]).toEqual(input.data.parts?.[1])
    expect(await expandClaudeSkillChips(sessionId, input, ['ask-matt'])).toBe(input)
  })

  it('prefers bundled over managed and workspace for open built-in Cherry Assistant', async () => {
    session('claude-code', { builtin_role: 'assistant' })
    const pluginDir = await setupBuiltinPlugin('cherry-assistant', ['ask-matt'])
    const bundled = await writeSkill(path.join(pluginDir, 'skills'), 'ask-matt', 'ask-matt', true)
    await managedSkill('ask-matt', false)
    await writeSkill(path.join(workspace, '.claude', 'skills'), 'ask-matt', 'ask-matt', false)

    const input = save(textPart(prompt, chip('ask-matt')))
    const result = await expandClaudeSkillChips(sessionId, input, ['ask-matt'])
    expect(textOf(result)).toBe(`${buildSkillCommandPrompt(bundled, '')} Help with this type.`)
  })

  it('follows managed-before-workspace precedence when disable-model-invocation differs', async () => {
    session('claude-code')
    const managedDescriptor = await managedSkill('managed-only', true)
    await writeSkill(path.join(workspace, '.claude', 'skills'), 'managed-only', 'managed-only', false)

    await managedSkill('managed-ordinary', false)
    await writeSkill(path.join(workspace, '.claude', 'skills'), 'managed-ordinary', 'managed-ordinary', true)

    const input = save(
      textPart('Use the managed-only skill.', chip('managed-only')),
      textPart('Use the managed-ordinary skill.', chip('managed-ordinary'))
    )
    const result = await expandClaudeSkillChips(sessionId, input, ['managed-only', 'managed-ordinary'])
    expect(textOf(result, 0)).toBe(buildSkillCommandPrompt(managedDescriptor, ''))
    expect(result.data.parts?.[1]).toEqual(input.data.parts?.[1])
  })

  it('leaves non-claude-code agent messages unchanged', async () => {
    session('pi-durable')
    await writeSkill(path.join(workspace, '.claude', 'skills'), 'ask-matt')
    const input = save(textPart(prompt, chip('ask-matt')))
    expect(await expandClaudeSkillChips(sessionId, input, 'all')).toBe(input)
  })
})
