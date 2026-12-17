import '@data/services/AgentGlobalSkillService'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { application } from '@application'
import { defineServerPlugin } from '@cherrystudio/plugin-sdk/server'
import { agentContextProviderHook } from '@cherrystudio/plugin-sdk/server/agent'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentService } from '@data/services/AgentService'
import { createAgentDataDirectory } from '@main/ai/agents/agentDataDirectory'
import { buildClaudeAgentPrompt } from '@main/ai/runtime/claudeCode/settingsBuilder'
import { buildPiAgentPrompt } from '@main/ai/runtime/piDurable/piPrompt'
import { BaseService } from '@main/core/lifecycle'
import { PluginRegistryService } from '@main/services/plugins/PluginRegistryService'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'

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
    agentService.createAgentWithId(id, { type: 'pi-durable', name: 'New Agent', model, instructions: undefined })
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
    const newAgent = async (type: 'claude-code' | 'pi-durable') => {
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

    it('Pi Durable calls it from a codemode script', async () => {
      const { agent, agentDataPath } = await newAgent('pi-durable')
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

  // Catches a render_ui name the runtime cannot call, or a Pi call routed through codemode, which draws nothing.
  describe('render_ui guidance through each runtime prompt entry point', () => {
    const established = (type: 'claude-code' | 'pi-durable') => ({
      type,
      name: 'Agent',
      instructions: 'Help.',
      configuration: { bootstrap_completed: true },
      modelName: null
    })
    const piPrompt = (genUiEnabled: boolean, disabledTools: string[] = []) =>
      buildPiAgentPrompt({
        agent: established('pi-durable'),
        workspacePath,
        agentDataPath: workspacePath,
        channelLinked: false,
        genUiEnabled,
        disabledTools: new Set(disabledTools),
        knowledgeBaseScope: []
      })

    it('Claude Code names the direct tool', async () => {
      const { append } = await buildClaudeAgentPrompt({
        agent: established('claude-code'),
        cwd: workspacePath,
        agentDataPath: workspacePath,
        disallowedTools: [],
        genUiEnabled: true
      })

      expect(append).toContain('## Inline UI\n`mcp__cherry-tools__render_ui` draws UI')
      expect(append).toContain('use AskUserQuestion rather than fields and Buttons')
    })

    it('Pi Durable names the direct tool, which scripts cannot call', async () => {
      const { append } = await piPrompt(true)

      expect(append).toContain('## Inline UI\n`mcp__cherry_tools__render_ui` draws UI')
      expect(append).not.toContain('tools.mcp__cherry_tools__render_ui')
    })

    it('leaves the section out when the switch is off or the tool is disabled', async () => {
      for (const { blocks } of [await piPrompt(false), await piPrompt(true, ['mcp__cherry_tools__render_ui'])]) {
        expect(blocks.some(({ key }) => key === 'gen_ui')).toBe(false)
      }
    })
  })

  // Catches Markdown pictures sent to a chat channel as raw text, and guidance the session cannot act on.
  describe('picture guidance through each runtime prompt entry point', () => {
    const agent = {
      name: 'Agent',
      instructions: 'Help.',
      configuration: { bootstrap_completed: true },
      modelName: null
    }
    const offers = {
      'claude-code': async ({ channelLinked = false, webTools = true }) =>
        buildClaudeAgentPrompt({
          agent: { ...agent, type: 'claude-code' },
          cwd: workspacePath,
          agentDataPath: workspacePath,
          channelLinked,
          genUiEnabled: false,
          disallowedTools: webTools ? [] : ['mcp__cherry-tools__web_search', 'mcp__cherry-tools__web_fetch']
        }),
      'pi-durable': async ({ channelLinked = false, webTools = true }) =>
        buildPiAgentPrompt({
          agent: { ...agent, type: 'pi-durable' },
          workspacePath,
          agentDataPath: workspacePath,
          channelLinked,
          genUiEnabled: false,
          disabledTools: new Set(webTools ? [] : ['mcp__cherry_tools__web_search', 'mcp__cherry_tools__web_fetch']),
          knowledgeBaseScope: []
        })
    }

    it.each(['claude-code', 'pi-durable'] as const)('%s', async (runtime) => {
      const hasPictures = async (session: { channelLinked?: boolean; webTools?: boolean }) =>
        (await offers[runtime](session)).blocks.some(({ key }) => key === 'pictures')

      expect(await hasPictures({})).toBe(true)
      expect(await hasPictures({ channelLinked: true })).toBe(false)
      expect(await hasPictures({ webTools: false })).toBe(false)
    })
  })

  it('personalizes a new Agent with a configured role without replacing that role', async () => {
    const id = randomUUID()
    const agentDataPath = await createAgentDataDirectory(root, id)
    agentService.createAgentWithId(id, {
      type: 'pi-durable',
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

  it('stops prompt construction when a deny-mode workspace hook fails', async () => {
    BaseService.resetInstances()
    onTestFinished(() => BaseService.resetInstances())
    const registry = new PluginRegistryService()
    await registry.registerPlugin(
      defineServerPlugin({
        id: 'fixture.policy',
        hooks: [{ id: agentContextProviderHook.id, onError: 'deny' }],
        setup(ctx) {
          ctx.hooks.tap(agentContextProviderHook, async () => {
            throw new Error('unavailable')
          })
        }
      })
    )
    MockApplicationUtils.setService('PluginRegistryService', registry)
    onTestFinished(() => MockApplicationUtils.resetServices())
    const id = randomUUID()
    const agentDataPath = await createAgentDataDirectory(root, id)
    agentService.createAgentWithId(id, { type: 'claude-code', name: 'Agent', model })
    await expect(buildAgentPrompt({ workspacePath, agentDataPath, agent: agentService.getAgent(id)! })).rejects.toThrow(
      'Plugin "fixture.policy" denied the hook'
    )
  })

  it('skips plugin context collection and omits plugin_context for sealed Agents', async () => {
    const defaultGetPath = vi.mocked(application.getPath).getMockImplementation()!
    const getPathSpy = vi
      .spyOn(application, 'getPath')
      .mockImplementation((key, file) =>
        key === 'feature.agents.builtin'
          ? path.resolve('resources/builtin-agents', file ?? '')
          : defaultGetPath(key, file)
      )
    onTestFinished(() => getPathSpy.mockRestore())

    BaseService.resetInstances()
    onTestFinished(() => BaseService.resetInstances())
    const registry = new PluginRegistryService()
    const provider = vi.fn(async () => ({ id: 'git', content: 'Current branch: feat/secret' }))
    await registry.registerPlugin(
      defineServerPlugin({
        hooks: [{ id: agentContextProviderHook.id, onError: 'pass' }],
        id: 'fixture.git',
        setup: (ctx) => {
          ctx.hooks.tap(agentContextProviderHook, provider)
        }
      })
    )
    MockApplicationUtils.setService('PluginRegistryService', registry)
    onTestFinished(() => MockApplicationUtils.resetServices())

    const agentDataPath = await createAgentDataDirectory(root, 'cherry-support')
    const result = await buildAgentPrompt({
      workspacePath,
      agentDataPath,
      agent: {
        name: 'Cherry Support',
        instructions: 'Support instructions.',
        configuration: { builtin_role: BUILTIN_AGENT_ROLE.SUPPORT, bootstrap_completed: true },
        modelName: null
      }
    })

    expect(provider).not.toHaveBeenCalled()
    expect(result.blocks.some(({ key }) => key === 'plugin_context')).toBe(false)
    expect(result.append).not.toContain('feat/secret')
    expect(result.append).not.toContain('Workspace Context from Plugins')
  })

  describe('tool call descriptions follow the UI language', () => {
    const agent = {
      name: 'Reviewer',
      instructions: 'Review changes.',
      configuration: { bootstrap_completed: true },
      modelName: null
    }
    const toolPurposeBlock = async (options: { effectiveLanguage?: string | null } = {}) => {
      const { blocks } = await buildAgentPrompt({ workspacePath, agentDataPath: workspacePath, agent, ...options })
      return blocks.find(({ key }) => key === 'tool_purpose_language')
    }

    afterEach(() => {
      MockMainPreferenceServiceUtils.setPreferenceValue('app.language', null)
    })

    it('asks for `description` arguments in the current UI language', async () => {
      MockMainPreferenceServiceUtils.setPreferenceValue('app.language', 'zh-CN')

      const block = await toolPurposeBlock()

      expect(block?.kind).toBe('setting')
      expect(block?.text).toContain('`description` argument')
      expect(block?.text).toContain('write that summary in Chinese (Simplified)')
    })

    it('uses the new UI language for prompts built after a language switch', async () => {
      MockMainPreferenceServiceUtils.setPreferenceValue('app.language', 'zh-CN')
      expect((await toolPurposeBlock())?.text).toContain('in Chinese (Simplified)')

      MockMainPreferenceServiceUtils.setPreferenceValue('app.language', 'ja-JP')
      const block = await toolPurposeBlock()
      expect(block?.text).toContain('in Japanese')
      expect(block?.text).not.toContain('Chinese')
    })

    it('uses a materialized language instead of reading the UI language again', async () => {
      MockMainPreferenceServiceUtils.setPreferenceValue('app.language', 'ja-JP')

      const { blocks } = await buildAgentPrompt({
        workspacePath,
        agentDataPath: workspacePath,
        agent,
        toolPurposeLanguage: 'Chinese (Simplified)'
      })

      expect(blocks.find(({ key }) => key === 'tool_purpose_language')?.text).toContain(
        'write that summary in Chinese (Simplified)'
      )
    })

    it('follows the system locale when no UI language is chosen', async () => {
      MockMainPreferenceServiceUtils.setPreferenceValue('app.language', null)

      expect((await toolPurposeBlock())?.text).toContain('write that summary in English')
    })

    it('keeps the reply language separate from the tool description language', async () => {
      MockMainPreferenceServiceUtils.setPreferenceValue('app.language', 'zh-TW')

      const { blocks } = await buildAgentPrompt({
        workspacePath,
        agentDataPath: workspacePath,
        agent,
        effectiveLanguage: 'English'
      })

      expect(blocks.find(({ key }) => key === 'language')?.text).toContain('respond in English')
      expect(blocks.find(({ key }) => key === 'tool_purpose_language')?.text).toContain(
        'write that summary in Chinese (Traditional)'
      )
    })
  })
})
