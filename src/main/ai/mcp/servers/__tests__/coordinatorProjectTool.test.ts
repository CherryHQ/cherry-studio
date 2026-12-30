import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { seedCoordinatorTurn } from '@test-helpers/db/coordinatorTurn'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentWorkspaceService as workspaces } from '@data/services/AgentWorkspaceService'
import { recordProjectRuleProposal } from '@data/services/assistantPlaybookProposals'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { AgentWorkspaceStorageService } from '@main/ai/agents/AgentWorkspaceStorageService'
import type { TrustedTurn } from '@main/ai/agentSession/paAccess'
import { coordinatorAccess } from '@main/ai/toolApproval/piCoordinatorApproval'
import type { PiApprovalContext } from '@main/ai/toolApproval/piToolGate'
import { BaseService } from '@main/core/lifecycle/BaseService'

import { createCoordinatorTools } from '../coordinatorTools'

describe('coordinator project tool', () => {
  const dbh = setupTestDatabase({ wal: true })
  const signal = new AbortController().signal
  let root: string
  const getPath = vi.mocked(application.getPath)
  const originalGetPath = getPath.getMockImplementation()!

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'pa-project-tool-'))
    BaseService.resetInstances()
    MockApplicationUtils.setService('AgentWorkspaceStorageService', new AgentWorkspaceStorageService())
    getPath.mockImplementation((key, file) => {
      if (key === 'feature.personal_assistant.project_workspaces') return path.join(root, 'managed-projects')
      if (key === 'feature.agents.builtin') return path.resolve('resources/builtin-agents')
      return originalGetPath(key, file)
    })
  })

  afterEach(async () => {
    getPath.mockImplementation(originalGetPath)
    MockApplicationUtils.resetServices()
    await rm(root, { recursive: true, force: true })
  })

  const callProject = (origin: TrustedTurn, args: Record<string, unknown>, projectRoot = false) => {
    const tool = createCoordinatorTools(projectRoot).find((entry) => entry.name === 'project')
    if (!tool) throw new Error('Missing project coordinator tool')
    expect(tool.delegation).toBeFalsy()
    return tool.execute(origin, args, signal)
  }

  it('lists projects and available workspaces, enables with recon, creates managed projects, updates lifecycle, and resolves proposals', async () => {
    const repoDir = path.join(root, 'alpha')
    const otherDir = path.join(root, 'beta')
    await import('node:fs/promises').then(async ({ mkdir }) => {
      await mkdir(repoDir, { recursive: true })
      await mkdir(otherDir, { recursive: true })
    })
    await writeFile(path.join(repoDir, 'package.json'), JSON.stringify({ dependencies: { react: '^19.0.0' } }))
    await writeFile(path.join(repoDir, 'AGENTS.md'), '# Alpha rules\n')
    await writeFile(path.join(repoDir, 'TODO.md'), '- [ ] Ship onboarding recon\n')

    const alphaWs = workspaces.findOrCreateByPath(repoDir, { name: 'Alpha' })
    const betaWs = workspaces.findOrCreateByPath(otherDir, { name: 'Beta' })

    const host = seedCoordinatorTurn(dbh.db)
    const turn = host.next('turn-1', 'Manage my projects')

    // 1. list shows both un-enabled workspaces
    const initialList = await callProject(turn, { action: 'list' })
    expect(initialList.isError, initialList.output).toBeFalsy()
    const parsedInitial = JSON.parse(initialList.output)
    expect(parsedInitial.projects).toEqual([])
    expect(parsedInitial.availableWorkspaces.map((w: { workspaceId: string }) => w.workspaceId)).toEqual(
      expect.arrayContaining([alphaWs.id, betaWs.id])
    )

    // 2. enable returns { project, recon } and applies instructions/policy_override
    const enabled = await callProject(turn, {
      action: 'enable',
      workspace_id: alphaWs.id,
      instructions: 'Always run unit tests.',
      policy_override: { permissionMode: 'default' }
    })
    expect(enabled.isError, enabled.output).toBeFalsy()
    const parsedEnabled = JSON.parse(enabled.output)
    expect(parsedEnabled.project).toMatchObject({
      workspaceId: alphaWs.id,
      state: 'active',
      instructions: 'Always run unit tests.',
      policyOverride: { permissionMode: 'default' }
    })
    expect(parsedEnabled.recon).toMatchObject({
      workspaceId: alphaWs.id,
      name: 'Alpha',
      hasAgentInstructions: true,
      openTodos: ['Ship onboarding recon']
    })
    expect(parsedEnabled.recon.stack).toEqual(expect.arrayContaining(['Node.js', 'React']))

    // 3. create_managed creates a new managed project
    const managed = await callProject(turn, {
      action: 'create_managed',
      name: 'Weekly Research',
      instructions: 'Track market benchmarks.'
    })
    expect(managed.isError, managed.output).toBeFalsy()
    const parsedManaged = JSON.parse(managed.output)
    expect(parsedManaged.project).toMatchObject({
      name: 'Weekly Research',
      managed: true,
      state: 'active',
      instructions: 'Track market benchmarks.'
    })

    // 4. pause -> resume -> update -> archive
    const paused = await callProject(turn, {
      action: 'pause',
      workspace_id: alphaWs.id,
      expected_revision: parsedEnabled.project.revision
    })
    expect(paused.isError, paused.output).toBeFalsy()
    const pausedProject = JSON.parse(paused.output).project
    expect(pausedProject.state).toBe('paused')

    const resumed = await callProject(turn, {
      action: 'resume',
      workspace_id: alphaWs.id,
      expected_revision: pausedProject.revision
    })
    expect(resumed.isError, resumed.output).toBeFalsy()
    const resumedProject = JSON.parse(resumed.output).project
    expect(resumedProject.state).toBe('active')

    const updated = await callProject(turn, {
      action: 'update',
      workspace_id: alphaWs.id,
      expected_revision: resumedProject.revision,
      instructions: 'Run unit and type checks.'
    })
    expect(updated.isError, updated.output).toBeFalsy()
    const updatedProject = JSON.parse(updated.output).project
    expect(updatedProject.instructions).toBe('Run unit and type checks.')

    // 5. resolve_proposal accepts a saved rule proposal
    const proposal = recordProjectRuleProposal({
      workspaceId: alphaWs.id,
      source: 'steer',
      proposedRule: 'Prefer pnpm exec vitest run'
    })
    expect(proposal).toBeDefined()
    const resolved = await callProject(turn, {
      action: 'resolve_proposal',
      workspace_id: alphaWs.id,
      proposal_id: proposal!.id,
      decision: 'accept'
    })
    expect(resolved.isError, resolved.output).toBeFalsy()
    const resolvedProject = JSON.parse(resolved.output).project
    expect(resolvedProject.instructions).toContain('Prefer pnpm exec vitest run')
    expect(resolvedProject.ruleProposals).toBeUndefined()

    const archived = await callProject(turn, {
      action: 'archive',
      workspace_id: alphaWs.id,
      expected_revision: resolvedProject.revision
    })
    expect(archived.isError, archived.output).toBeFalsy()
    expect(JSON.parse(archived.output).project.state).toBe('archived')
  })

  it('scopes list for Project Coordinators and rejects project mutations from Project Coordinators', async () => {
    const dirA = path.join(root, 'proj-a')
    const dirB = path.join(root, 'proj-b')
    await import('node:fs/promises').then(async ({ mkdir }) => {
      await mkdir(dirA, { recursive: true })
      await mkdir(dirB, { recursive: true })
    })
    const wsA = workspaces.findOrCreateByPath(dirA, { name: 'Project A' })
    const wsB = workspaces.findOrCreateByPath(dirB, { name: 'Project B' })
    pa.enableProject({ workspaceId: wsA.id })
    pa.enableProject({ workspaceId: wsB.id })

    const projectHost = seedCoordinatorTurn(dbh.db, wsA.id)
    const projectTurn = projectHost.next('proj-turn', 'List my project', (sessionId, inputId) => {
      publications.recordInputTx(dbh.db, sessionId, inputId)
    })

    const listed = await callProject(projectTurn, { action: 'list' }, true)
    expect(listed.isError, listed.output).toBeFalsy()
    const parsed = JSON.parse(listed.output)
    expect(parsed.projects).toHaveLength(1)
    expect(parsed.projects[0].workspaceId).toBe(wsA.id)
    expect(parsed).not.toHaveProperty('availableWorkspaces')

    const pauseAttempt = await callProject(
      projectTurn,
      { action: 'pause', workspace_id: wsA.id, expected_revision: parsed.projects[0].revision },
      true
    )
    expect(pauseAttempt.isError).toBe(true)
    expect(pauseAttempt.output).toContain('global Personal Assistant')

    const createAttempt = await callProject(projectTurn, { action: 'create_managed', name: 'Blocked' }, true)
    expect(createAttempt.isError).toBe(true)
    expect(createAttempt.output).toContain('global Personal Assistant')
  })

  it('auto-approves mcp__workspace__project on root coordinator turns and ships Ambient Scout + project recon prompt guidance', () => {
    const ctx: PiApprovalContext = {
      sessionId: 'pa-coord',
      workspacePath: '/tmp/workspace',
      agentDataPath: '/tmp/agent-data',
      additionalReadOnlyRoots: [],
      getInteractionState: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
      getPermissionMode: () => 'default',
      isDisabled: () => false,
      coordinatorTools: new Set(['mcp__workspace__project'])
    }
    const access = coordinatorAccess(
      ctx,
      { tool: 'mcp__workspace__project', nested: false },
      { action: 'list' },
      { currentTurn: 'interactive', userResponse: 'stream' },
      false
    )
    expect(access).toEqual({ enabled: true, approval: 'auto' })

    const nestedAccess = coordinatorAccess(
      ctx,
      { tool: 'mcp__workspace__project', nested: true },
      { action: 'list' },
      { currentTurn: 'interactive', userResponse: 'stream' },
      false
    )
    expect(nestedAccess).toEqual({ enabled: false, approval: 'prompt' })

    const def = JSON.parse(readFileSync('resources/builtin-agents/personal-assistant/agent.json', 'utf8')) as {
      instructions: string
    }
    expect(def.instructions).toContain('summarize the returned recon')
    expect(def.instructions).toContain('delivery: "conditional"')
    expect(def.instructions).toContain('execution: "coordinate"')
    expect(def.instructions).toContain('no_change')
  })

  it('requires user approval for first-time local path onboarding, registers and enables it, and blocks unsafe paths', async () => {
    const newFolder = path.join(root, 'finance-docs')
    await mkdir(newFolder, { recursive: true })
    await writeFile(path.join(newFolder, 'TODO.md'), '- [ ] Reconcile Q4 invoices\n')

    const ctx = { coordinatorTools: new Set(['mcp__workspace__project']) } as unknown as PiApprovalContext
    const interactive = { currentTurn: 'interactive' as const, userResponse: 'stream' as const }

    // Unregistered local path requires prompt approval on first use
    expect(
      coordinatorAccess(
        ctx,
        { tool: 'mcp__workspace__project', nested: false },
        { action: 'enable', path: newFolder },
        interactive,
        false
      )
    ).toEqual({ enabled: true, approval: 'prompt', interactiveOnly: true })

    const host = seedCoordinatorTurn(dbh.db)
    const turn = host.next('turn-path-1', 'Add my finance folder')
    const enabled = await callProject(turn, {
      action: 'enable',
      path: newFolder,
      name: 'Finance Docs',
      instructions: 'Compare invoice totals neutrally.'
    })
    expect(enabled.isError, enabled.output).toBeFalsy()
    const parsed = JSON.parse(enabled.output)
    expect(parsed.project).toMatchObject({
      name: 'Finance Docs',
      state: 'active',
      instructions: 'Compare invoice totals neutrally.'
    })
    expect(parsed.recon.openTodos).toEqual(['Reconcile Q4 invoices'])

    // Once registered as a user workspace, the same path no longer requires first-time registration prompt
    expect(
      coordinatorAccess(
        ctx,
        { tool: 'mcp__workspace__project', nested: false },
        { action: 'enable', path: newFolder },
        interactive,
        false
      )
    ).toEqual({ enabled: true, approval: 'auto', interactiveOnly: true })

    // Unsafe roots, protected credential folders, and missing directories are rejected with DispatchInputCorrection
    const fakeHome = path.join(root, 'fake-home')
    const fakeSsh = path.join(fakeHome, '.ssh')
    await mkdir(fakeSsh, { recursive: true })
    const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(fakeHome)
    try {
      const homeBlocked = await callProject(turn, { action: 'enable', path: fakeHome })
      expect(homeBlocked.isError).toBe(true)
      expect(homeBlocked.output).toContain('home directory')

      const sshBlocked = await callProject(turn, { action: 'enable', path: fakeSsh })
      expect(sshBlocked.isError).toBe(true)
      expect(sshBlocked.output).toContain('protected credential')

      const rootBlocked = await callProject(turn, { action: 'enable', path: path.parse(root).root })
      expect(rootBlocked.isError).toBe(true)

      const missingBlocked = await callProject(turn, { action: 'enable', path: path.join(root, 'does-not-exist') })
      expect(missingBlocked.isError).toBe(true)

      const bothBlocked = await callProject(turn, {
        action: 'enable',
        workspace_id: parsed.project.workspaceId,
        path: newFolder
      })
      expect(bothBlocked.isError).toBe(true)

      // Symlink pointing to home or ~/.ssh cannot bypass the guard
      const trickyLink = path.join(root, 'innocent-link')
      await symlink(fakeSsh, trickyLink)
      const symlinkBlocked = await callProject(turn, { action: 'enable', path: trickyLink })
      expect(symlinkBlocked.isError).toBe(true)
      expect(symlinkBlocked.output).toContain('protected credential')
    } finally {
      homedirSpy.mockRestore()
    }
  })
})
