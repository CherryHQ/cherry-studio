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
import { personalAssistantTable } from '@data/db/schemas/personalAssistant'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { CHERRY_SUPPORT_AGENT_ID } from '@shared/ai/builtinAgent'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'
import type { CherryMessagePart } from '@shared/data/types/message'
import type { ComposerMessageToken } from '@shared/data/types/uiParts'

import { runtimeDriverRegistry } from '../registry'
import { expandPiSkillPrompt } from './piCommandCatalog'
import { PiDurableRuntimeDriver } from './PiDurableRuntimeDriver'

const sessionId = 'pi-skill-session'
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

describe('expandPiSkillPrompt', () => {
  const dbh = setupTestDatabase()
  let agentId: string
  let root: string
  let workspace: string
  let managed: string

  beforeEach(async () => {
    root = await realpath(tempDir('pi-skill-commands'))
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
      role === 'support' ? CHERRY_SUPPORT_AGENT_ID : role === 'assistant' ? 'cherry-assistant' : 'pi-skill-agent'
    dbh.db
      .insert(agentTable)
      .values({ id: agentId, type, name: 'Test', instructions: '', configuration, orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({
        id: sessionId,
        agentId,
        workspaceId: 'workspace',
        name: 'Test',
        orderKey: 'a0',
        purpose: role === 'personal-assistant' ? 'coordinator' : 'ordinary'
      })
      .run()
    if (role === 'personal-assistant')
      dbh.db.insert(personalAssistantTable).values({ scope: 'global', agentId, mainSessionId: sessionId }).run()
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

  async function setupBuiltinPlugin(builtinDirName: string, skillNames: string[]) {
    const builtin = path.join(root, 'feature.agents.builtin')
    const roleDir = path.join(builtin, builtinDirName)
    const pluginDir = path.join(builtin, 'cherry-assistant', '.claude')
    await mkdir(roleDir, { recursive: true })
    await writeFile(path.join(roleDir, 'agent.json'), JSON.stringify({ skills: skillNames }))
    await mkdir(path.join(pluginDir, '.claude-plugin'), { recursive: true })
    await writeFile(path.join(pluginDir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'cherry-builtin' }))
    return pluginDir
  }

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
    const result = await expandPiSkillPrompt(sessionId, input)
    expect(textOf(result)).toBe(
      `Lead\n ${buildSkillCommandPrompt(first, '')}  Then ${buildSkillCommandPrompt(second, '')}\nEnd `
    )
    expect(result.data.parts?.[1]).toEqual(attachment)
    expect(JSON.stringify(input)).toBe(original)
  })

  it.each(['assistant', 'personal-assistant'] as const)(
    'uses bundled before managed, managed before workspace, and .claude before .agents for %s while retaining excluded spans',
    async (role) => {
      session('pi-durable', { builtin_role: role })
      const pluginDir = await setupBuiltinPlugin('cherry-assistant', ['cherry-studio-feedback'])
      const paDirectory = path.join(root, 'feature.agents.builtin', 'personal-assistant')
      await mkdir(paDirectory, { recursive: true })
      await writeFile(path.join(paDirectory, 'agent.json'), JSON.stringify({ instructions: 'Coordinate work.' }))
      const bundled = await writeSkill(path.join(pluginDir, 'skills'), 'cherry-studio-feedback')
      await managedSkill('cherry-studio-feedback')
      const claude = path.join(workspace, '.claude', 'skills')
      const agents = path.join(workspace, '.agents', 'skills')
      await writeSkill(claude, 'cherry-studio-feedback')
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
        'cherry-studio-feedback',
        'managed-first',
        'disabled',
        'workspace-first',
        'cherry-browser',
        'no-descriptor',
        'unknown',
        '../outside'
      ]
      const input = save(...names.map((name) => textPart(`Use the ${name} skill.`, chip(name))))
      const result = await expandPiSkillPrompt(sessionId, input)
      expect(textOf(result, 0)).toBe(buildSkillCommandPrompt(bundled, ''))
      expect(textOf(result, 1)).toBe(buildSkillCommandPrompt(installed, ''))
      expect(textOf(result, 3)).toBe(buildSkillCommandPrompt(local, ''))
      for (const index of [2, 4, 5, 6, 7]) expect(result.data.parts?.[index]).toEqual(input.data.parts?.[index])
    }
  )

  it('resolves sealed Pi selections only through the role bundle', async () => {
    session('pi-durable', { builtin_role: 'support' })
    const pluginDir = await setupBuiltinPlugin('cherry-support', ['ask-matt'])
    const descriptor = await writeSkill(path.join(pluginDir, 'skills'), 'ask-matt')
    await managedSkill('ask-matt')
    await writeSkill(path.join(workspace, '.claude', 'skills'), 'ask-matt')
    await writeSkill(path.join(workspace, '.claude', 'skills'), 'external')
    const input = save(textPart(prompt, chip('ask-matt')), textPart('Use the external skill.', chip('external')))
    const result = await expandPiSkillPrompt(sessionId, input)
    expect(textOf(result)).toContain(JSON.stringify(descriptor))
    expect(result.data.parts?.[1]).toEqual(input.data.parts?.[1])
  })

  it('keeps Local list chip text unchanged', async () => {
    session('local')
    await writeSkill(path.join(workspace, '.claude', 'skills'), 'ask-matt')
    const input = save(textPart(prompt, chip('ask-matt')))
    expect(await expandPiSkillPrompt(sessionId, input)).toBe(input)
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
      expect(textOf(await expandPiSkillPrompt(sessionId, input))).toBe(
        buildSkillCommandPrompt(review, 'staged changes')
      )
      const combined = save(
        textPart(`${prefix} Use the ask-matt skill.`, slash, chip('ask-matt', prefix.length + 1, 1))
      )
      expect(textOf(await expandPiSkillPrompt(sessionId, combined))).toBe(
        buildSkillCommandPrompt(review, `staged changes ${buildSkillCommandPrompt(askMatt, '')}`)
      )
    } finally {
      runtimeDriverRegistry.clearForTest()
    }
  })
})
