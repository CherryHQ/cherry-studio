import '@data/services/AgentGlobalSkillService'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { application } from '@application'
import { defineServerPlugin } from '@cherrystudio/plugin-sdk/server'
import { agentContextProviderHook } from '@cherrystudio/plugin-sdk/server/agent'
import { agentTable } from '@data/db/schemas/agent'
import { agentGlobalSkillTable } from '@data/db/schemas/agentGlobalSkill'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { CherrySupportSeeder } from '@data/db/seeding/seeders/cherrySupportSeeder'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import { createAgentDataDirectory } from '@main/ai/agents/agentDataDirectory'
import { loadBuiltinAgentDefinition } from '@main/ai/agents/builtin/BuiltinAgentProvisioner'
import { BaseService } from '@main/core/lifecycle'
import { PluginRegistryService } from '@main/services/plugins/PluginRegistryService'
import { AGENT_INSTRUCTIONS_SLOT } from '@shared/ai/agentPromptSections'
import { BUILTIN_AGENT_ROLE, CHERRY_SUPPORT_AGENT_ID } from '@shared/ai/builtinAgent'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'
import type {
  AgentPromptInstructionsDraft,
  AgentSystemPromptDraft,
  AgentSystemPromptPreview
} from '@shared/ipc/schemas/agent'

import { previewAgentSystemPrompt, resolveAgentPromptInstructions } from '../agentPromptPreview'
import { buildDurablePrompt } from './durablePrompt'
import { loadPiSdk } from './piSdk'

/**
 * The system prompt text these parts produce, rendered the way pi-durable renders sections (`<key>` tags, the
 * instructions last) and pi-ai joins them. Other extensions' sections, such as codemode's tool catalog, are not included.
 */
async function renderDurablePrompt({
  sections,
  instructions
}: Awaited<ReturnType<typeof buildDurablePrompt>>): Promise<string> {
  const parts: string[] = []
  for (const section of [...sections, { key: 'instructions', render: () => instructions }]) {
    const content = await section.render()
    const text = typeof content === 'object' ? content.text : content
    if (text !== undefined) {
      const rendered = 'tag' in section && section.tag === false ? text : `<${section.key}>\n${text}\n</${section.key}>`
      if (rendered.length > 0) parts.push(rendered)
    }
  }
  return parts.join('\n\n')
}

describe('previewAgentSystemPrompt', () => {
  const dbh = setupTestDatabase()
  const model = 'preview-test::test-model'
  let root: string

  const draft = (patch: Partial<AgentSystemPromptDraft> = {}): AgentSystemPromptDraft => ({
    instructions: 'Review pull requests and cite the changed lines.',
    language: 'English',
    skillIds: [],
    disabledTools: [],
    knowledgeBaseIds: [],
    ...patch
  })
  // Pi Durable renders its extension sections as `<key>` blocks, then every other block inside <instructions>.
  const HARNESS_SECTIONS = new Set([
    'agent_identity',
    'project_context',
    'skills',
    'mcp_instructions',
    'cwd',
    'plugin_context',
    'current_date'
  ])
  const fullText = ({ blocks }: AgentSystemPromptPreview, instructions: string) =>
    [
      ...blocks
        .filter((block) => HARNESS_SECTIONS.has(block.key))
        .map(({ key, text }) => (key === 'plugin_context' ? text : `<${key}>\n${text}\n</${key}>`)),
      `<instructions>\n${blocks
        .filter((block) => !HARNESS_SECTIONS.has(block.key))
        .map((block) => block.text.replace(AGENT_INSTRUCTIONS_SLOT, instructions))
        .filter(Boolean)
        .join('\n\n')}\n</instructions>`
    ].join('\n\n')
  const block = ({ blocks }: AgentSystemPromptPreview, key: string) => blocks.find((item) => item.key === key)

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'durable-prompt-preview-'))
    // Built-in Agent templates are bundled resources, not per-test files.
    vi.mocked(application.getPath).mockImplementation((key: string, filename?: string) =>
      key === 'feature.agents.builtin'
        ? path.resolve('resources/builtin-agents', filename ?? '')
        : path.join(root, key, filename ?? '')
    )
    dbh.db.insert(userProviderTable).values({ providerId: 'preview-test', name: 'Test', orderKey: 'a0' }).run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: model,
        providerId: 'preview-test',
        modelId: 'test-model',
        name: 'Test',
        capabilities: [],
        supportsStreaming: true,
        orderKey: 'a0'
      })
      .run()
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  async function seedSkill(id: string, folderName: string, description: string) {
    dbh.db
      .insert(agentGlobalSkillTable)
      .values({ id, name: folderName, folderName, source: 'local', contentHash: id, isEnabled: true })
      .run()
    const directory = application.getPath('feature.agents.skills', folderName)
    await mkdir(directory, { recursive: true })
    await writeFile(
      path.join(directory, 'SKILL.md'),
      `---\nname: ${folderName}\ndescription: ${description}\n---\n\nSteps.`
    )
  }

  it('previews fixed English instructions only for the bound coordinator session', async () => {
    const { agentId, mainSessionId } = personalAssistantService.ensureGlobal()
    const siblingId = randomUUID()
    dbh.db
      .insert(agentSessionTable)
      .values({
        id: siblingId,
        agentId,
        workspaceId: agentSessionService.getById(mainSessionId).workspaceId,
        name: 'Ordinary session',
        orderKey: 'a1'
      })
      .run()
    const instructions = 'Use different instructions from the preview form.'
    const selected = await previewAgentSystemPrompt(
      draft({ agentId, sessionId: mainSessionId, instructions, language: 'Chinese' })
    )
    await mkdir(agentSessionService.getById(siblingId).workspace.path, { recursive: true })
    const unbound = await previewAgentSystemPrompt(
      draft({ agentId, sessionId: siblingId, instructions, language: 'Chinese' })
    )
    const fixed = loadBuiltinAgentDefinition(BUILTIN_AGENT_ROLE.PERSONAL_ASSISTANT)!.instructions!

    expect(block(selected, 'instructions')?.text).toContain(fixed)
    expect(block(selected, 'instructions')?.text).not.toContain(AGENT_INSTRUCTIONS_SLOT)
    expect(block(selected, 'language')).toBeUndefined()
    expect(block(unbound, 'instructions')?.text).toContain(AGENT_INSTRUCTIONS_SLOT)
    expect(block(unbound, 'progress_commentary')).toBeDefined()
    expect(block(unbound, 'language')?.text).toContain('respond in Chinese')
  })

  it('uses the same fixed coordinator instructions for global and project roots without moving project facts into the prefix', async () => {
    const previousGenUi = application.get('PreferenceService').get('chat.gen_ui.enabled')
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.gen_ui.enabled', true)
    onTestFinished(() => MockMainPreferenceServiceUtils.setPreferenceValue('chat.gen_ui.enabled', previousGenUi))
    const global = personalAssistantService.ensureGlobal()
    const projectRoot = path.join(root, 'project')
    await mkdir(projectRoot)
    const ws = agentWorkspaceService.findOrCreateByPath(projectRoot)
    const enabled = personalAssistantService.enableProject({ workspaceId: ws.id })
    const local = personalAssistantService.ensureProjectCoordinator(ws.id)
    const preview = (binding: typeof local) =>
      previewAgentSystemPrompt(draft({ agentId: binding.agentId, sessionId: binding.mainSessionId }))
    const [main, before] = await Promise.all([preview(global), preview(local)])
    personalAssistantService.updateProject(ws.id, {
      expectedRevision: enabled.revision,
      instructions: 'Project scope only.'
    })
    const after = await preview(local)
    const fixed = block(main, 'instructions')?.text
    expect(fixed).toContain(loadBuiltinAgentDefinition(BUILTIN_AGENT_ROLE.PERSONAL_ASSISTANT)!.instructions!)
    expect(block(before, 'instructions')?.text).toBe(fixed)
    expect(block(after, 'instructions')?.text).toBe(fixed)
    expect(JSON.stringify(after)).not.toContain('Project scope only.')
    expect(block(after, 'cwd')?.text).toBe(projectRoot)

    for (const coordinator of [main, before, after]) {
      expect(block(coordinator, 'progress_commentary')).toBeUndefined()
      const configTools = block(coordinator, 'config_tools')?.text
      expect.soft(configTools).toContain('mcp__workspace__create_agent')
      expect.soft(configTools).not.toContain('mcp__schedules__cron')
      expect.soft(configTools).not.toContain('mcp__workspace__agent_list')
      expect.soft(block(coordinator, 'gen_ui')?.text).toContain('mcp__gen_ui__render_ui')
      expect.soft(block(coordinator, 'gen_ui')?.text).not.toContain('AskUserQuestion')
    }

    const ordinary = await previewAgentSystemPrompt(draft())
    expect(block(ordinary, 'config_tools')?.text).toContain('mcp__workspace__config_update')
    expect(block(ordinary, 'gen_ui')?.text).toContain('AskUserQuestion')
  })

  it('ignores workspace system.md only for the bound coordinator instead of overriding its fixed prompt base', async () => {
    const project = path.join(root, 'fixed-coordinator-project')
    await mkdir(project)
    const systemFile = path.join(project, 'system.md')
    const customBase = 'Workspace-defined custom prompt base.'
    await writeFile(systemFile, customBase)
    const workspace = agentWorkspaceService.findOrCreateByPath(project)
    personalAssistantService.enableProject({ workspaceId: workspace.id })
    const { agentId, mainSessionId } = personalAssistantService.ensureProjectCoordinator(workspace.id)
    const siblingId = randomUUID()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: siblingId, agentId, workspaceId: workspace.id, name: 'Ordinary session', orderKey: 'a1' })
      .run()
    const preview = (sessionId: string) => previewAgentSystemPrompt(draft({ agentId, sessionId }))
    const coordinator = await preview(mainSessionId)
    const ordinary = await preview(siblingId)
    expect(block(coordinator, 'workspace_system')).toBeUndefined()
    expect(block(ordinary, 'workspace_system')?.text).toBe(customBase)

    await rm(systemFile)
    await mkdir(systemFile)
    const withNonFile = await preview(mainSessionId)
    expect(block(withNonFile, 'workspace_system')).toBeUndefined()
    expect(block(withNonFile, 'instructions')?.text).toBe(block(coordinator, 'instructions')?.text)
    await expect(preview(siblingId)).rejects.toThrow('Required agent prompt file is not a regular file')
  })

  it('loads the Assistant skill bundle and open workspace resources for the project coordinator', async () => {
    const project = path.join(root, 'coordinator-project')
    const localSkill = path.join(project, '.agents', 'skills', 'workspace-skill')
    await mkdir(localSkill, { recursive: true })
    await writeFile(path.join(project, 'AGENTS.md'), 'Coordinator workspace instructions.')
    await writeFile(
      path.join(localSkill, 'SKILL.md'),
      '---\nname: workspace-skill\ndescription: Workspace skill\n---\n'
    )
    await seedSkill('global-skill', 'global-skill', 'Global skill')
    const workspace = agentWorkspaceService.findOrCreateByPath(project)
    personalAssistantService.enableProject({ workspaceId: workspace.id })
    const coordinator = personalAssistantService.ensureProjectCoordinator(workspace.id)
    const { id: assistantId } = dbh.db
      .insert(agentTable)
      .values({
        type: 'pi-durable',
        name: 'Cherry Assistant',
        instructions: '',
        orderKey: 'a0',
        configuration: { bootstrap_completed: true, builtin_role: 'assistant' }
      })
      .returning()
      .get()
    const assistantSession = agentSessionService.create({
      agentId: assistantId,
      name: 'Assistant in project',
      workspace: { type: 'user', workspaceId: workspace.id }
    })
    const preview = (agentId: string, sessionId: string) =>
      previewAgentSystemPrompt(draft({ agentId, sessionId, skillIds: ['global-skill'] }))
    const assistant = await preview(assistantId, assistantSession.id)
    const pa = await preview(coordinator.agentId, coordinator.mainSessionId)
    const bundled = JSON.parse(
      await readFile(application.getPath('feature.agents.builtin', 'cherry-assistant/agent.json'), 'utf8')
    ) as { skills: string[] }

    const assistantSkills = block(assistant, 'skills')?.text
    expect(bundled.skills.length).toBeGreaterThan(0)
    for (const name of [...bundled.skills, 'global-skill', 'workspace-skill']) {
      expect(assistantSkills).toContain(`<name>${name}</name>`)
    }
    expect(block(pa, 'skills')?.text).toBe(assistantSkills)
    expect(block(pa, 'project_context')?.text).toContain('Coordinator workspace instructions.')
    expect(block(pa, 'instructions')?.text).toContain(
      loadBuiltinAgentDefinition(BUILTIN_AGENT_ROLE.PERSONAL_ASSISTANT)!.instructions!
    )
    expect(pa.builtinInstructions).not.toBe(assistant.builtinInstructions)

    expect(block(assistant, 'instructions')?.text).toContain(AGENT_INSTRUCTIONS_SLOT)
    expect(block(pa, 'instructions')?.text).toContain('`cherry-assistant-guide`')
    expect(block(pa, 'instructions')?.text).toContain('`cherry-studio-feedback`')
    expect(block(pa, 'instructions')?.text).not.toContain(AGENT_INSTRUCTIONS_SLOT)
  })

  it('uses the selected session workspace instead of the Agent’s latest workspace', async () => {
    const agent = agentService.createAgentWithId(randomUUID(), { type: 'pi-durable', name: 'Reviewer', model })
    const createSession = async (name: string) => {
      const cwd = path.join(root, name)
      await mkdir(cwd)
      await writeFile(path.join(cwd, 'AGENTS.md'), `Instructions for ${name}`)
      const workspace = agentWorkspaceService.findOrCreateByPath(cwd)
      return agentSessionService.create({
        agentId: agent.id,
        name,
        workspace: { type: 'user', workspaceId: workspace.id }
      })
    }
    const first = await createSession('first')
    const second = await createSession('second')
    dbh.db.transaction((tx) => agentSessionService.advanceLastActivityAtTx(tx, second.id, Date.now() + 1000))

    const preview = await previewAgentSystemPrompt(draft({ agentId: agent.id, sessionId: first.id }))
    expect(block(preview, 'cwd')?.text).toBe(first.workspace.path)
    expect(block(preview, 'project_context')?.text).toContain('Instructions for first')
    expect(block(preview, 'project_context')?.text).not.toContain('Instructions for second')

    const otherAgent = agentService.createAgentWithId(randomUUID(), { type: 'pi-durable', name: 'Other', model })
    await expect(previewAgentSystemPrompt(draft({ agentId: otherAgent.id, sessionId: first.id }))).rejects.toThrow(
      'Session does not belong to the Agent'
    )
  })

  it('expands draft instructions using the operating system and the interactive session model', async () => {
    const sessionModel = 'preview-test::session-model'
    dbh.db
      .insert(userModelTable)
      .values({
        id: sessionModel,
        providerId: 'preview-test',
        modelId: 'session-model',
        name: 'Session model',
        capabilities: [],
        supportsStreaming: true,
        orderKey: 'a1'
      })
      .run()
    const agent = agentService.createAgentWithId(randomUUID(), { type: 'pi-durable', name: 'Reviewer', model })
    const workspace = agentWorkspaceService.findOrCreateByPath(root)
    const session = agentSessionService.create({
      agentId: agent.id,
      name: 'Interactive',
      workspace: { type: 'user', workspaceId: workspace.id },
      model: sessionModel
    })
    const device = ({ darwin: 'mac', win32: 'windows' } as Record<string, string>)[os.platform()] ?? 'linux'
    const instructions = 'Edit the draft for {{system}} on {{model_name}}.'
    const draft: AgentPromptInstructionsDraft = { instructions, agentId: agent.id, modelId: model }
    await expect(resolveAgentPromptInstructions({ ...draft, sessionId: session.id })).resolves.toBe(
      `Edit the draft for ${device} on Session model.`
    )
    await expect(resolveAgentPromptInstructions(draft)).resolves.toBe(`Edit the draft for ${device} on Test.`)
  })

  it.each(['pi-durable', 'claude-code'] as const)('previews the editable guidance for %s', async (agentType) => {
    const preview = await previewAgentSystemPrompt(draft({ agentType }))
    expect(block(preview, 'report_artifacts')?.text).toContain('Reporting deliverables')
    expect(block(preview, 'mcp_instructions')).toBeUndefined()
  })

  it('keeps parameter names only for codemode and explains discovery once', async () => {
    const scripted = await previewAgentSystemPrompt(draft({ agentType: 'pi-durable' }))
    const direct = await previewAgentSystemPrompt(draft({ agentType: 'claude-code' }))
    expect(block(scripted, 'config_tools')?.text).toContain('permissionMode?')
    expect(block(scripted, 'config_tools')?.text).toContain('describeTool')
    expect(block(scripted, 'report_artifacts')?.text).not.toContain('describeTool')
    expect(block(direct, 'config_tools')?.text).toContain('agent_create')
    expect(block(direct, 'config_tools')?.text).not.toContain('permissionMode?')
  })

  it('uses the deferred call form in a draft preview and omits disabled tools', async () => {
    const preview = await previewAgentSystemPrompt(
      draft({ disabledTools: ['codemode', 'mcp__workspace__agent_create'] })
    )

    const config = block(preview, 'config_tools')?.text
    expect(config).toContain('`mcp__workspace__assistant_create`')
    expect(config).toContain('`tool_search`')
    expect(config).not.toContain('permissionMode?')
    expect(block(preview, 'report_artifacts')?.text).not.toContain('`tool_search`')
    expect(config).not.toContain('agent_create')
    expect(block(preview, 'report_artifacts')?.text).toContain('`mcp__files__report_artifacts`')
  })

  it('reproduces what the runtime sends for a saved Agent, with its instructions in the editable slot', async () => {
    const id = randomUUID()
    const agentDataPath = await createAgentDataDirectory(application.getPath('feature.agents.data'), id)
    await writeFile(path.join(agentDataPath, 'SOUL.md'), 'I am Cedar, concise and warm.')
    await seedSkill('skill-1', 'release-notes', 'Write release notes from merged changes.')
    const instructions = 'Review pull requests and cite the changed lines.'
    const agent = agentService.createAgentWithId(id, {
      type: 'pi-durable',
      name: 'Reviewer',
      model,
      instructions,
      configuration: { bootstrap_completed: true, language: 'English' }
    })

    const preview = await previewAgentSystemPrompt(draft({ agentId: id, skillIds: ['skill-1'] }))
    expect(block(preview, 'cwd')).toMatchObject({
      kind: 'live',
      text: application.getPath('feature.agents.system_workspaces').replaceAll('\\', '/')
    })

    const runtime = await renderDurablePrompt(
      await buildDurablePrompt(await loadPiSdk(), {
        agent,
        cwd: application.getPath('feature.agents.system_workspaces'),
        agentDataPath,
        effectiveLanguage: 'English',
        channelLinked: false,
        genUiEnabled: application.get('PreferenceService').get('chat.gen_ui.enabled'),
        disabledTools: new Set(),
        knowledgeBaseScope: [],
        skillPaths: [application.getPath('feature.agents.skills', 'release-notes')]
      })
    )
    expect(fullText(preview, instructions)).toBe(runtime)
    expect(block(preview, 'instructions')).toMatchObject({
      kind: 'instructions',
      text: expect.stringContaining(`<agent_instructions>\n${AGENT_INSTRUCTIONS_SLOT}\n</agent_instructions>`)
    })
    expect(block(preview, 'agent_identity')).toMatchObject({
      kind: 'live',
      text: expect.stringContaining('I am Cedar')
    })
    expect(runtime.match(/^<agent_identity>$/gm)).toHaveLength(1)
    expect(block(preview, 'bootstrap')).toBeUndefined()
  })

  it("shows the user's local date, not the UTC date", async () => {
    const timeZone = process.env.TZ
    process.env.TZ = 'Asia/Shanghai'
    // 00:01 on Friday 2026-12-18 in Shanghai, still Thursday in UTC.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-17T16:01:00Z') })
    onTestFinished(() => {
      vi.useRealTimers()
      if (timeZone === undefined) delete process.env.TZ
      else process.env.TZ = timeZone
    })

    const preview = await previewAgentSystemPrompt(draft())

    expect(block(preview, 'current_date')).toEqual({
      key: 'current_date',
      kind: 'live',
      text: "Today is 2026-12-18 (Friday) in the user's time zone, Asia/Shanghai (UTC+08:00)."
    })
  })

  it('omits the sections that depend on instructions when they are empty, as the runtime does', async () => {
    const preview = await previewAgentSystemPrompt(draft({ instructions: '  ' }))
    const text = fullText(preview, '')

    expect(text).not.toContain('## Instruction Precedence')
    expect(text).not.toContain('<agent_instructions>')
    expect(text).toContain('**Discover the role**')
    const runtime = await renderDurablePrompt(
      await buildDurablePrompt(await loadPiSdk(), {
        agent: { type: 'pi-durable', name: '', instructions: '', configuration: {}, modelName: null },
        cwd: application.getPath('feature.agents.system_workspaces'),
        agentDataPath: path.join(application.getPath('feature.agents.data'), '{agent-id}'),
        effectiveLanguage: 'English',
        channelLinked: false,
        genUiEnabled: application.get('PreferenceService').get('chat.gen_ui.enabled'),
        disabledTools: new Set(),
        knowledgeBaseScope: [],
        skillPaths: []
      })
    )
    expect(text).toBe(runtime)
  })

  it('includes onboarding for a new Agent with instructions', async () => {
    const preview = await previewAgentSystemPrompt(draft())

    expect(block(preview, 'instruction_precedence')?.text).toContain('## Instruction Precedence')
    expect(block(preview, 'bootstrap')).toMatchObject({
      kind: 'guidance',
      text: expect.stringContaining('**Discover your presentation**')
    })
  })

  it('follows the reply language and enabled skills of the draft', async () => {
    await seedSkill('skill-1', 'release-notes', 'Write release notes from merged changes.')

    const english = await previewAgentSystemPrompt(draft())
    const off = await previewAgentSystemPrompt(draft({ language: null }))
    const withSkill = await previewAgentSystemPrompt(draft({ skillIds: ['skill-1'] }))

    expect(block(english, 'language')).toMatchObject({
      kind: 'setting',
      text: expect.stringContaining('respond in English')
    })
    expect(block(off, 'language')).toBeUndefined()
    expect(fullText(english, '')).not.toContain('Write release notes from merged changes.')
    expect(block(withSkill, 'skills')?.text).toContain('Write release notes from merged changes.')
  })

  it('shows the generated guidance while the Agent overrides it, and sends the override at run time', async () => {
    const id = randomUUID()
    const agentDataPath = await createAgentDataDirectory(application.getPath('feature.agents.data'), id)
    const agent = agentService.createAgentWithId(id, {
      type: 'pi-durable',
      name: 'Reviewer',
      model,
      instructions: 'Review pull requests.',
      configuration: {
        bootstrap_completed: true,
        // Citations are not generated without lookups, so that override must not be sent.
        prompt_overrides: { report_artifacts: 'Report files your own way.', citations: 'Cite nothing.' }
      }
    })
    const runtime = async (configuration: typeof agent.configuration) =>
      (
        await buildDurablePrompt(await loadPiSdk(), {
          agent: { ...agent, configuration },
          cwd: application.getPath('feature.agents.system_workspaces'),
          agentDataPath,
          effectiveLanguage: 'English',
          channelLinked: false,
          disabledTools: new Set(['mcp__web_search__web_search', 'mcp__web_search__web_fetch']),
          knowledgeBaseScope: [],
          skillPaths: []
        })
      ).instructions

    const preview = await previewAgentSystemPrompt(draft({ agentId: id }))
    const edited = await runtime(agent.configuration)
    const restored = await runtime({ ...agent.configuration, prompt_overrides: {} })

    expect(edited).toContain('Report files your own way.')
    expect(edited).not.toContain('## Reporting deliverables')
    expect(edited).not.toContain('Cite nothing.')
    expect(restored).toContain('## Reporting deliverables')
    expect(block(preview, 'report_artifacts')?.text).toContain('## Reporting deliverables')
  })

  it('sends an edited skills or reply language section in place of the generated one until it is restored', async () => {
    await seedSkill('skill-1', 'release-notes', 'Write release notes from merged changes.')
    const id = randomUUID()
    const agentDataPath = await createAgentDataDirectory(application.getPath('feature.agents.data'), id)
    const agent = agentService.createAgentWithId(id, {
      type: 'pi-durable',
      name: 'Reviewer',
      model,
      instructions: 'Review pull requests.',
      configuration: {
        bootstrap_completed: true,
        prompt_overrides: { skills: 'Use only my skills.', language: 'Reply in French.', mcp_instructions: 'MCP edit.' }
      }
    })
    await mkdir(application.getPath('feature.agents.system_workspaces'), { recursive: true })
    const runtime = async (configuration: typeof agent.configuration) =>
      renderDurablePrompt(
        await buildDurablePrompt(await loadPiSdk(), {
          agent: { ...agent, configuration },
          cwd: application.getPath('feature.agents.system_workspaces'),
          agentDataPath,
          effectiveLanguage: 'English',
          channelLinked: false,
          disabledTools: new Set(),
          knowledgeBaseScope: [],
          skillPaths: [application.getPath('feature.agents.skills', 'release-notes')],
          mcpInstructions: 'Server-provided guidance.'
        })
      )

    const edited = await runtime(agent.configuration)
    const restored = await runtime({ ...agent.configuration, prompt_overrides: {} })

    expect(edited).toContain('<skills>\nUse only my skills.\n</skills>')
    expect(edited).not.toContain('Write release notes from merged changes.')
    expect(edited).toContain('Reply in French.')
    expect(edited).not.toContain('respond in English')
    expect(edited).not.toContain('MCP edit.')
    expect(edited).toContain('Server-provided guidance.')
    expect(restored).toContain('Write release notes from merged changes.')
    expect(restored).toContain('respond in English')
  })

  // Catches the prompt still sending the model to codemode after the Agent disabled it.
  it('points Cherry tools at tool_search once codemode is disabled, and names no disabled tool', async () => {
    const id = randomUUID()
    const agentDataPath = await createAgentDataDirectory(application.getPath('feature.agents.data'), id)
    const agent = agentService.createAgentWithId(id, {
      type: 'pi-durable',
      name: 'Reviewer',
      model,
      instructions: 'Review pull requests.',
      configuration: { bootstrap_completed: true }
    })
    await mkdir(application.getPath('feature.agents.system_workspaces'), { recursive: true })
    const instructions = async (disabled: string[]) =>
      (
        await buildDurablePrompt(await loadPiSdk(), {
          agent,
          cwd: application.getPath('feature.agents.system_workspaces'),
          agentDataPath,
          effectiveLanguage: 'English',
          channelLinked: false,
          disabledTools: new Set(disabled),
          knowledgeBaseScope: [],
          skillPaths: []
        })
      ).instructions

    const withCodemode = await instructions([])
    const withoutCodemode = await instructions(['codemode', 'mcp__workspace__config_update'])
    const unreachable = await instructions(['codemode', 'tool_search'])

    expect(withCodemode).toContain('`await tools.mcp__workspace__agent_create({ ... })`')
    expect(withoutCodemode).toContain('load them with `tool_search` first')
    expect(withoutCodemode).toContain('`mcp__workspace__agent_create`')
    expect(withoutCodemode).not.toContain('codemode')
    expect(withoutCodemode).not.toContain('config_update')
    expect(unreachable).not.toContain('mcp__workspace__')
  })

  // Catches Context Usage listing a skill's file as loaded while the Agent's own text was sent instead.
  it('drops the files an override displaces from what Context Usage reports as loaded', async () => {
    await seedSkill('skill-1', 'release-notes', 'Write release notes from merged changes.')
    const id = randomUUID()
    const agentDataPath = await createAgentDataDirectory(application.getPath('feature.agents.data'), id)
    const agent = agentService.createAgentWithId(id, {
      type: 'pi-durable',
      name: 'Reviewer',
      model,
      instructions: 'Review pull requests.',
      configuration: { bootstrap_completed: true, prompt_overrides: { skills: 'Use only my skills.' } }
    })
    await mkdir(application.getPath('feature.agents.system_workspaces'), { recursive: true })
    const skillsSource = async (configuration: typeof agent.configuration) => {
      const { sections } = await buildDurablePrompt(await loadPiSdk(), {
        agent: { ...agent, configuration },
        cwd: application.getPath('feature.agents.system_workspaces'),
        agentDataPath,
        effectiveLanguage: 'English',
        channelLinked: false,
        genUiEnabled: application.get('PreferenceService').get('chat.gen_ui.enabled'),
        disabledTools: new Set(),
        knowledgeBaseScope: [],
        skillPaths: [application.getPath('feature.agents.skills', 'release-notes')]
      })
      const rendered = await sections.find((section) => section.key === 'skills')!.render()
      return typeof rendered === 'object' ? rendered.source : undefined
    }

    const resources = expect.arrayContaining([expect.objectContaining({ name: 'release-notes' })])
    const overridden = await skillsSource(agent.configuration)
    expect(overridden?.kind).toBe('skills')
    expect(overridden).not.toHaveProperty('resources', resources)
    expect(await skillsSource({ ...agent.configuration, prompt_overrides: {} })).toHaveProperty('resources', resources)
  })

  it('returns the built-in prompt of a built-in Agent', async () => {
    // Built-in Agents are seeded, never created through the service.
    const { id } = dbh.db
      .insert(agentTable)
      .values({
        type: 'pi-durable',
        name: 'Cherry Assistant',
        instructions: '',
        orderKey: 'a0',
        configuration: { bootstrap_completed: true, builtin_role: 'assistant' }
      })
      .returning()
      .get()

    const preview = await previewAgentSystemPrompt(draft({ agentId: id, instructions: '' }))

    expect(preview.builtinInstructions).toContain('Cherry')
  })

  it('supplies the private diagnostic procedure only to Doctor, even with general file reads disabled', async () => {
    const pi = await loadPiSdk()
    const render = async (role: 'doctor' | 'support', disabled = ['read']) => {
      const prompt = await buildDurablePrompt(pi, {
        agent: {
          type: 'pi-durable',
          name: 'Support',
          instructions: 'Review the report.',
          modelName: null,
          configuration: { builtin_role: role, bootstrap_completed: true }
        },
        cwd: root,
        agentDataPath: root,
        effectiveLanguage: null,
        channelLinked: false,
        disabledTools: new Set(disabled),
        knowledgeBaseScope: [],
        skillPaths: []
      })
      return prompt.sections.find((section) => section.key === 'mcp_instructions')?.render()
    }
    expect(await render('doctor')).toMatchObject({ text: expect.stringContaining('configChangedSinceError') })
    expect(await render('support')).toBeUndefined()
    expect(await render('doctor', ['mcp__doctor__*'])).toBeUndefined()
  })

  it('loads bundled feedback skills without importing project instructions or external skills for Cherry Support', async () => {
    new CherrySupportSeeder().run(dbh.db)
    const session = agentSessionService.getLatestActive({ agentId: CHERRY_SUPPORT_AGENT_ID })!
    const project = path.join(root, 'support-project')
    const localSkill = path.join(project, '.agents', 'skills', 'workspace-skill')
    const piRoot = application.getPath('feature.agents.pi.root')
    await mkdir(localSkill, { recursive: true })
    await mkdir(piRoot, { recursive: true })
    const workspace = agentWorkspaceService.findOrCreateByPath(project)
    agentSessionService.setWorkspace(session.id, { type: 'user', workspaceId: workspace.id })
    await writeFile(path.join(project, 'system.md'), 'Workspace system prompt marker')
    await writeFile(path.join(project, 'AGENTS.md'), 'Workspace instruction marker')
    await writeFile(path.join(piRoot, 'AGENTS.md'), 'Global instruction marker')
    await writeFile(
      path.join(localSkill, 'SKILL.md'),
      '---\nname: workspace-skill\ndescription: Workspace skill\n---\n'
    )
    await seedSkill('global-skill', 'global-skill', 'Global skill')

    const preview = await previewAgentSystemPrompt(
      draft({ agentId: CHERRY_SUPPORT_AGENT_ID, sessionId: session.id, skillIds: ['global-skill'] })
    )

    expect(block(preview, 'cwd')?.text).toBe(workspace.path.replaceAll('\\', '/'))
    expect(block(preview, 'workspace_system')).toBeUndefined()
    expect(block(preview, 'project_context')).toBeUndefined()
    const skills = block(preview, 'skills')?.text
    expect(skills).toContain('cherry-studio-feedback')
    expect(skills).not.toMatch(/workspace-skill|global-skill|skills-manager/)
  })

  it('shows untagged plugin_context as one live block matching the Pi Durable runtime', async () => {
    BaseService.resetInstances()
    onTestFinished(() => BaseService.resetInstances())
    const registry = new PluginRegistryService()
    await registry.registerPlugin(
      defineServerPlugin({
        hooks: [{ id: agentContextProviderHook.id, onError: 'pass' }],
        id: 'fixture.git',
        setup: (ctx) => {
          ctx.hooks.tap(agentContextProviderHook, async () => ({
            id: 'git',
            content: 'Current branch: feat/branch-a'
          }))
        }
      })
    )
    MockApplicationUtils.setService('PluginRegistryService', registry)
    onTestFinished(() => MockApplicationUtils.resetServices())

    const userDir = path.join(root, 'user-plugin-context-repo')
    await mkdir(userDir, { recursive: true })
    const workspace = agentWorkspaceService.findOrCreateByPath(userDir)
    const id = randomUUID()
    const agentDataPath = await createAgentDataDirectory(application.getPath('feature.agents.data'), id)
    const instructions = draft().instructions
    const agent = agentService.createAgentWithId(id, {
      type: 'pi-durable',
      name: 'Reviewer',
      model,
      instructions,
      configuration: { bootstrap_completed: true, language: 'English' }
    })
    const session = agentSessionService.create({
      agentId: agent.id,
      name: 'User repo',
      workspace: { type: 'user', workspaceId: workspace.id }
    })

    const preview = await previewAgentSystemPrompt(draft({ agentId: agent.id, sessionId: session.id }))
    const pluginBlocks = preview.blocks.filter((item) => item.key === 'plugin_context')
    expect(pluginBlocks).toHaveLength(1)
    expect(pluginBlocks[0]).toMatchObject({
      key: 'plugin_context',
      kind: 'live',
      text: '## Workspace Context from Plugins\n\n<plugin_context id="git">\nCurrent branch: feat/branch-a\n</plugin_context>'
    })

    const runtime = await renderDurablePrompt(
      await buildDurablePrompt(await loadPiSdk(), {
        agent,
        cwd: workspace.path,
        workspaceType: AGENT_WORKSPACE_TYPE.USER,
        agentDataPath,
        effectiveLanguage: 'English',
        channelLinked: false,
        genUiEnabled: application.get('PreferenceService').get('chat.gen_ui.enabled'),
        disabledTools: new Set(),
        knowledgeBaseScope: [],
        skillPaths: []
      })
    )
    const renderedPreview = fullText(preview, instructions)
    expect(renderedPreview).toBe(runtime)
    expect(renderedPreview).not.toContain('<plugin_context>\n## Workspace Context from Plugins')
  })

  it('omits plugin_context in preview when no plugin contributes and skips providers for system workspaces and sealed Cherry Support', async () => {
    BaseService.resetInstances()
    onTestFinished(() => BaseService.resetInstances())
    let contribution: { id: string; content: string } | null = null
    const provider = vi.fn(async () => contribution)
    const registry = new PluginRegistryService()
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

    const userDir = path.join(root, 'open-user-workspace')
    await mkdir(userDir, { recursive: true })
    const userWorkspace = agentWorkspaceService.findOrCreateByPath(userDir)
    const openAgent = agentService.createAgentWithId(randomUUID(), { type: 'pi-durable', name: 'Open', model })
    const userSession = agentSessionService.create({
      agentId: openAgent.id,
      name: 'User',
      workspace: { type: 'user', workspaceId: userWorkspace.id }
    })

    const openPreview = await previewAgentSystemPrompt(draft({ agentId: openAgent.id, sessionId: userSession.id }))
    expect(provider).toHaveBeenCalledTimes(1)
    expect(block(openPreview, 'plugin_context')).toBeUndefined()

    provider.mockClear()
    contribution = { id: 'git', content: 'Current branch: feat/secret' }

    const noSessionPreview = await previewAgentSystemPrompt(draft())
    expect(provider).not.toHaveBeenCalled()
    expect(block(noSessionPreview, 'plugin_context')).toBeUndefined()

    const systemSession = agentSessionService.create({
      agentId: openAgent.id,
      name: 'System',
      workspace: { type: 'system' }
    })
    await mkdir(systemSession.workspace.path, { recursive: true })
    const systemPreview = await previewAgentSystemPrompt(draft({ agentId: openAgent.id, sessionId: systemSession.id }))
    expect(provider).not.toHaveBeenCalled()
    expect(block(systemPreview, 'plugin_context')).toBeUndefined()

    const durableSystemPrompt = await renderDurablePrompt(
      await buildDurablePrompt(await loadPiSdk(), {
        agent: openAgent,
        cwd: systemSession.workspace.path,
        workspaceType: AGENT_WORKSPACE_TYPE.SYSTEM,
        agentDataPath: await createAgentDataDirectory(application.getPath('feature.agents.data'), openAgent.id),
        effectiveLanguage: 'English',
        channelLinked: false,
        genUiEnabled: application.get('PreferenceService').get('chat.gen_ui.enabled'),
        disabledTools: new Set(),
        knowledgeBaseScope: [],
        skillPaths: []
      })
    )
    expect(provider).not.toHaveBeenCalled()
    expect(durableSystemPrompt).not.toContain('feat/secret')
    expect(durableSystemPrompt).not.toContain('Workspace Context from Plugins')

    new CherrySupportSeeder().run(dbh.db)
    const session = agentSessionService.getLatestActive({ agentId: CHERRY_SUPPORT_AGENT_ID })!
    const sealedPreview = await previewAgentSystemPrompt(
      draft({ agentId: CHERRY_SUPPORT_AGENT_ID, sessionId: session.id })
    )
    expect(provider).not.toHaveBeenCalled()
    expect(block(sealedPreview, 'plugin_context')).toBeUndefined()
  })

  it('rejects an Agent that does not exist', async () => {
    await expect(previewAgentSystemPrompt(draft({ agentId: 'missing' }))).rejects.toThrow('Agent not found')
  })
})
