import { randomUUID } from 'node:crypto'

import { setupTestDatabase } from '@test-helpers/db'
import { describe, expect, it, vi } from 'vitest'

import '@data/services/AgentGlobalSkillService'
import '@data/services/AgentSessionMessageService'
import '@data/services/AgentTaskService'
import '@data/services/MessageService'
import '@data/services/ProviderRegistryService'
import { application } from '@application'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentWorkspaceEnvironmentService } from '@data/services/AgentWorkspaceEnvironmentService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { modelService } from '@data/services/ModelService'
import { providerService } from '@data/services/ProviderService'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'
import { ENDPOINT_TYPE } from '@shared/data/types/model'

vi.mock('@data/dataApiDataChange', () => ({ notifyDataApiDataChange: vi.fn() }))

describe('AgentWorkspaceEnvironmentService.listAllActiveWithDetails', () => {
  setupTestDatabase()

  it('returns active environments with workspace info, branch, and active/trashed bound sessions while excluding released rows', () => {
    const dbService = application.get('DbService')
    const providerId = `custom-prov-${randomUUID().slice(0, 8)}`
    providerService.create({
      providerId,
      name: 'Test Provider',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://example.invalid/v1' }
      }
    })
    const [model] = modelService.create([{ dto: { providerId, modelId: 'test-model', name: 'Test Model' } }])
    const agent = agentService.createAgentWithId(randomUUID(), {
      name: 'Test Agent',
      type: 'claude-code',
      model: model.id
    })
    const workspace = agentWorkspaceService.findOrCreateByPath(`/tmp/ws-${randomUUID()}`, {
      name: 'cherry-studio'
    })

    const activeEnv = dbService.withWriteTx((tx) =>
      agentWorkspaceEnvironmentService.createTx(tx, {
        workspaceId: workspace.id,
        name: 'cherry-studio (feat/storage)',
        path: `/tmp/wt-active-${randomUUID()}`,
        pluginId: 'cherry.vcs',
        provisionerId: 'git-worktree',
        provisionerStateJson: JSON.stringify({ branch: 'feat/storage' })
      })
    )

    const releasedEnv = dbService.withWriteTx((tx) =>
      agentWorkspaceEnvironmentService.createTx(tx, {
        workspaceId: workspace.id,
        name: 'cherry-studio (old)',
        path: `/tmp/wt-released-${randomUUID()}`,
        pluginId: 'cherry.vcs',
        provisionerId: 'git-worktree',
        provisionerStateJson: JSON.stringify({ branch: 'cherry/old' })
      })
    )
    dbService.withWriteTx((tx) => {
      agentWorkspaceEnvironmentService.markReleasedTx(tx, releasedEnv.id)
    })

    const badJsonEnv = dbService.withWriteTx((tx) =>
      agentWorkspaceEnvironmentService.createTx(tx, {
        workspaceId: workspace.id,
        name: 'cherry-studio (broken-json)',
        path: `/tmp/wt-bad-${randomUUID()}`,
        pluginId: 'cherry.vcs',
        provisionerId: 'git-worktree',
        provisionerStateJson: '{not-json'
      })
    )

    const liveSessionId = randomUUID()
    const trashedSessionId = randomUUID()
    dbService.withWriteTx((tx) => {
      agentSessionService.createTx(
        tx,
        liveSessionId,
        {
          agentId: agent.id,
          name: 'Active session',
          workspace: { type: AGENT_WORKSPACE_TYPE.USER, workspaceId: workspace.id }
        },
        'conversation',
        Date.now(),
        null,
        null,
        activeEnv.id
      )
      agentSessionService.createTx(
        tx,
        trashedSessionId,
        {
          agentId: agent.id,
          name: 'Trashed session',
          workspace: { type: AGENT_WORKSPACE_TYPE.USER, workspaceId: workspace.id }
        },
        'conversation',
        Date.now(),
        null,
        null,
        activeEnv.id
      )
    })
    agentSessionService.delete(trashedSessionId)

    const results = agentWorkspaceEnvironmentService.listAllActiveWithDetails()
    expect(results.map((r) => r.id).sort()).toEqual([activeEnv.id, badJsonEnv.id].sort())

    const activeResult = results.find((r) => r.id === activeEnv.id)!
    expect(activeResult.workspaceName).toBe('cherry-studio')
    expect(activeResult.workspacePath).toBe(workspace.path)
    expect(activeResult).not.toHaveProperty('branch')
    expect(activeResult).not.toHaveProperty('repoRoot')
    expect(activeResult).not.toHaveProperty('commonDir')
    expect(activeResult.boundSessions).toHaveLength(2)
    expect(activeResult.boundSessions.find((s) => s.id === liveSessionId)).toEqual({
      id: liveSessionId,
      name: 'Active session',
      trashed: false
    })
    expect(activeResult.boundSessions.find((s) => s.id === trashedSessionId)).toEqual({
      id: trashedSessionId,
      name: 'Trashed session',
      trashed: true
    })

    const badResult = results.find((r) => r.id === badJsonEnv.id)!
    expect(badResult.boundSessions).toEqual([])
  })
})
