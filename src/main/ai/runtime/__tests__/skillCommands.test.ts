import { mkdir, realpath, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { tempDir } from '@test-helpers/piTestSupport'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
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

import { PiDurableRuntimeDriver } from '../piDurable/PiDurableRuntimeDriver'
import { runtimeDriverRegistry } from '../registry'
import { withRuntimeSkillPrompt } from '../skillCommands'

const sessionId = 'skill-session'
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

async function writeSkill(root: string, folderName: string, name = folderName, userOnly = true) {
  const dir = path.join(root, folderName)
  await mkdir(dir, { recursive: true })
  const descriptor = path.join(dir, 'SKILL.md')
  await writeFile(
    descriptor,
    `---\nname: ${name}\ndescription: Test skill.\ndisable-model-invocation: ${userOnly}\n---\nInstructions.\n`
  )
  return descriptor
}

describe('withRuntimeSkillPrompt', () => {
  const dbh = setupTestDatabase()
  let agentId: string
  let root: string
  let workspace: string
  let managed: string

  beforeEach(async () => {
    root = await realpath(tempDir('runtime-skills'))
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
    agentId = configuration?.builtin_role === 'support' ? CHERRY_SUPPORT_AGENT_ID : 'skill-agent'
    dbh.db
      .insert(agentTable)
      .values({ id: agentId, type, name: 'Test', instructions: '', configuration, orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: sessionId, agentId, workspaceId: 'workspace', name: 'Test', orderKey: 'a0' })
      .run()
  }

  async function managedSkill(folderName: string, isEnabled = true, source = 'local') {
    const descriptor = await writeSkill(managed, folderName)
    dbh.db
      .insert(agentGlobalSkillTable)
      .values({ id: folderName, folderName, name: folderName, source, isEnabled: true, contentHash: 'test' })
      .run()
    dbh.db.insert(agentSkillTable).values({ agentId, skillId: folderName, isEnabled }).run()
    return descriptor
  }

  it('expands the explicit Claude selection and keeps identical prose without a chip', async () => {
    session('claude-code')
    const descriptor = await writeSkill(path.join(workspace, '.claude', 'skills'), 'ask-matt', 'another-name')
    const selected = save(textPart(prompt, chip('ask-matt')))
    const plain = save(textPart(prompt))
    const options = { allowedSkillNames: ['ask-matt'] }
    expect(textOf(await withRuntimeSkillPrompt(sessionId, selected, options))).toBe(
      `${buildSkillCommandPrompt(descriptor, '')} Help with this type.`
    )
    expect(await withRuntimeSkillPrompt(sessionId, plain, options)).toBe(plain)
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
      const result = await withRuntimeSkillPrompt(sessionId, input, { allowedSkillNames: ['ask-matt'] })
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
      expect(await withRuntimeSkillPrompt(sessionId, selected, { allowedSkillNames })).toBe(selected)
    }
    const all = { allowedSkillNames: 'all' as const }
    expect(textOf(await withRuntimeSkillPrompt(sessionId, selected, all))).toContain(JSON.stringify(descriptor))
    expect(await withRuntimeSkillPrompt(sessionId, ordinary, all)).toBe(ordinary)
    const unknown = save(textPart('Use the unknown skill.', chip('unknown')))
    expect(await withRuntimeSkillPrompt(sessionId, unknown, all)).toBe(unknown)
  })

  it('expands Pi chips in original offset order while preserving whitespace, attachments, and input', async () => {
    session('pi-durable')
    const skills = path.join(workspace, '.claude', 'skills')
    const first = await writeSkill(skills, 'ask-matt', 'another-name')
    const second = await writeSkill(skills, 'ordinary', 'ordinary', false)
    const text = 'Lead\n Use the ask-matt skill.  Then Use the ordinary skill.\nEnd '
    const selection = textPart(text, chip('ordinary', text.indexOf('Use the ordinary'), 1), chip('ask-matt', 6))
    const attachment = {
      type: 'file',
      url: 'file:///tmp/report.txt',
      mediaType: 'text/plain',
      filename: 'report.txt'
    } as const
    const input = save(selection, attachment)
    const original = JSON.stringify(input)
    const result = await withRuntimeSkillPrompt(sessionId, input)
    expect(textOf(result)).toBe(
      `Lead\n ${buildSkillCommandPrompt(first, '')}  Then ${buildSkillCommandPrompt(second, '')}\nEnd `
    )
    expect(result.data.parts?.[1]).toEqual(attachment)
    expect(JSON.stringify(input)).toBe(original)
  })

  it('uses managed before workspace and .claude before .agents while retaining excluded spans', async () => {
    session('pi-durable')
    const claude = path.join(workspace, '.claude', 'skills')
    const agents = path.join(workspace, '.agents', 'skills')
    const installed = await managedSkill('managed-first')
    await writeSkill(claude, 'managed-first')
    const local = await writeSkill(claude, 'workspace-first')
    await writeSkill(agents, 'workspace-first')
    await managedSkill('disabled', false)
    const browserSetting = 'app.browser.agent_control.enabled'
    const browserEnabled = MockMainPreferenceServiceUtils.getPreferenceValue(browserSetting)
    MockMainPreferenceServiceUtils.setPreferenceValue(browserSetting, false)
    onTestFinished(() => MockMainPreferenceServiceUtils.setPreferenceValue(browserSetting, browserEnabled))
    await managedSkill('cherry-browser', true, 'builtin')
    const missing = await managedSkill('no-descriptor')
    await unlink(missing)
    await writeSkill(root, 'outside')
    const names = [
      'managed-first',
      'disabled',
      'workspace-first',
      'cherry-browser',
      'no-descriptor',
      'unknown',
      '../outside'
    ]
    const input = save(...names.map((name) => textPart(`Use the ${name} skill.`, chip(name))))
    const result = await withRuntimeSkillPrompt(sessionId, input)
    expect(textOf(result)).toBe(buildSkillCommandPrompt(installed, ''))
    expect(textOf(result, 2)).toBe(buildSkillCommandPrompt(local, ''))
    for (const index of [1, 3, 4, 5, 6]) expect(result.data.parts?.[index]).toEqual(input.data.parts?.[index])
  })

  it('resolves sealed Claude selections only through the role bundle and qualified whitelist', async () => {
    session('claude-code', { builtin_role: 'support' })
    const builtin = path.join(root, 'feature.agents.builtin')
    const role = path.join(builtin, 'cherry-support')
    const plugin = path.join(builtin, 'cherry-assistant', '.claude')
    await mkdir(role, { recursive: true })
    await writeFile(path.join(role, 'agent.json'), JSON.stringify({ skills: ['ask-matt'] }))
    await mkdir(path.join(plugin, '.claude-plugin'), { recursive: true })
    await writeFile(
      path.join(plugin, '.claude-plugin', 'plugin.json'),
      JSON.stringify({ name: BUILTIN_AGENT_PLUGIN_NAME })
    )
    const descriptor = await writeSkill(path.join(plugin, 'skills'), 'ask-matt')
    await managedSkill('ask-matt')
    await writeSkill(path.join(workspace, '.claude', 'skills'), 'ask-matt')
    await writeSkill(path.join(workspace, '.claude', 'skills'), 'external')
    const input = save(textPart(prompt, chip('ask-matt')), textPart('Use the external skill.', chip('external')))
    const result = await withRuntimeSkillPrompt(sessionId, input, {
      allowedSkillNames: [`${BUILTIN_AGENT_PLUGIN_NAME}:ask-matt`, `${BUILTIN_AGENT_PLUGIN_NAME}:external`]
    })
    expect(textOf(result)).toContain(JSON.stringify(descriptor))
    expect(result.data.parts?.[1]).toEqual(input.data.parts?.[1])
    expect(await withRuntimeSkillPrompt(sessionId, input, { allowedSkillNames: ['ask-matt'] })).toBe(input)
  })

  it('preserves delivery, mismatched offsets, and slash token prose and skips overlaps', async () => {
    session('pi-durable')
    const skills = path.join(workspace, '.claude', 'skills')
    const descriptor = await writeSkill(skills, 'ask-matt')
    await writeSkill(skills, 'overlap')
    const invalid = save(textPart(prompt, chip('ask-matt', 1), { ...chip('ask-matt'), id: 'skill:/ask-matt' }))
    expect(await withRuntimeSkillPrompt(sessionId, invalid)).toBe(invalid)
    const selected = save(textPart(prompt, { ...chip('overlap', 0, 1), promptText: prompt }, chip('ask-matt')))
    const result = await withRuntimeSkillPrompt(sessionId, selected)
    expect(textOf(result)).toBe(`${buildSkillCommandPrompt(descriptor, '')} Help with this type.`)
    const delivery: AgentSessionMessageEntity = {
      ...selected,
      delivery: {
        version: 1,
        sender: { agentId: 'sender-agent', sessionId: 'sender-session' },
        receiver: { agentId, sessionId },
        replyPolicy: 'none',
        sourceMessageId: null,
        outcome: null,
        error: null,
        statusAt: new Date().toISOString(),
        status: 'accepted',
        inReplyTo: null,
        turnRef: null
      }
    }
    expect(await withRuntimeSkillPrompt(sessionId, delivery)).toBe(delivery)
  })

  it('keeps Local list chip text unchanged', async () => {
    session('local')
    await writeSkill(path.join(workspace, '.claude', 'skills'), 'ask-matt')
    const input = save(textPart(prompt, chip('ask-matt')))
    expect(await withRuntimeSkillPrompt(sessionId, input)).toBe(input)
  })

  it('preserves Pi slash arguments and expands the independent list chip within them', async () => {
    session('pi-durable')
    const skills = path.join(workspace, '.claude', 'skills')
    const review = await writeSkill(skills, 'review', 'review', false)
    const askMatt = await writeSkill(skills, 'ask-matt')
    runtimeDriverRegistry.register(new PiDurableRuntimeDriver())
    try {
      const prefix = '/skill:review staged changes'
      const slash = { ...chip('review'), id: 'skill:/review', promptText: '/skill:review' }
      const input = save(textPart(prefix, slash))
      expect(textOf(await withRuntimeSkillPrompt(sessionId, input))).toBe(
        buildSkillCommandPrompt(review, 'staged changes')
      )
      const combined = save(
        textPart(`${prefix} Use the ask-matt skill.`, slash, chip('ask-matt', prefix.length + 1, 1))
      )
      expect(textOf(await withRuntimeSkillPrompt(sessionId, combined))).toBe(
        buildSkillCommandPrompt(review, `staged changes ${buildSkillCommandPrompt(askMatt, '')}`)
      )
    } finally {
      runtimeDriverRegistry.clearForTest()
    }
  })
})
