import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { FallbackSystemPromptTracker } from '@cherrystudio/agent-runtime/stdio'
import { agentTable } from '@data/db/schemas/agent'
import { agentProviderTable } from '@data/db/schemas/agentProvider'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentSessionContextService } from '@data/services/AgentSessionContextService'
import { agentDataDirectoryPath } from '@main/ai/agents/agentDataDirectory'
import * as builtinAgentPlugins from '@main/services/plugins/builtinAgentPlugins'
import { projectBuiltinToolCall } from '@main/utils/builtinToolAdapter'
import { unwrapCherryGatewayToolName } from '@shared/ai/tools/cherryToolIdentity'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'

import { AcpConnection } from '../AcpConnection'
import { isCherryGatewayWireTool, normalizeGatewayWireToolName } from '../acpPermissionPolicy'

describe('AcpConnection custom profile contracts', () => {
  const dbh = setupTestDatabase()

  it('enforces strict P0-1 gateway wire-prefix matching and rejects bare/foreign tool names', () => {
    expect(
      isCherryGatewayWireTool(
        { title: 'mcp__cherry_studio__knowledge__kb_search', kind: 'other' },
        'cherry_studio',
        undefined
      )
    ).toBe(true)
    expect(
      isCherryGatewayWireTool(
        { title: 'mcp__cherry_studio_deadbeef__automation__js', kind: 'other' },
        'cherry_studio_deadbeef',
        undefined
      )
    ).toBe(true)
    expect(isCherryGatewayWireTool({ title: 'files_delete', kind: 'other' }, 'cherry_studio', undefined)).toBe(false)
    expect(isCherryGatewayWireTool({ title: 'workspace:exec', kind: 'other' }, 'cherry_studio', undefined)).toBe(false)
    expect(isCherryGatewayWireTool({ title: 'web_search_query', kind: 'other' }, 'cherry_studio', undefined)).toBe(
      false
    )
    expect(
      isCherryGatewayWireTool(
        { title: 'mcp__other_server__knowledge__kb_search', kind: 'other' },
        'cherry_studio',
        undefined
      )
    ).toBe(false)
    expect(
      isCherryGatewayWireTool(
        { title: 'mcp__cherry_studio_deadbeef__automation__js', kind: 'other' },
        'cherry_studio_12345678',
        undefined
      )
    ).toBe(false)
  })

  it('normalizes unique-session-mcp and colon wire server names before builtin tool unwrapping', () => {
    const normalized = normalizeGatewayWireToolName(
      'mcp__cherry_studio_deadbeef__automation__js',
      'cherry_studio_deadbeef'
    )
    expect(normalized).toBe('mcp__cherry_studio__automation__js')
    expect(unwrapCherryGatewayToolName(normalized!)).toBe('mcp__automation__js')
    expect(projectBuiltinToolCall(normalized!, { code: 'return 1' })).toBeDefined()

    expect(normalizeGatewayWireToolName('cherry_studio:redaction__redaction_status', 'cherry_studio')).toBe(
      'mcp__cherry_studio__redaction__redaction_status'
    )
  })

  it('persists fallback system prompt hash in agent_session_context.runtimeMeta and skips duplicate injection on resume', () => {
    const workspaceId = randomUUID()
    const agentId = randomUUID()
    const sessionId = randomUUID()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: workspaceId, name: 'Work', type: 'user', path: '/tmp/acp-custom-ws', orderKey: 'a0' })
      .run()
    dbh.db.insert(agentProviderTable).values({ id: 'local-acp', presetId: 'opencode', args: [], env: {} }).run()
    dbh.db
      .insert(agentTable)
      .values({ id: agentId, name: 'Custom ACP', type: 'local', instructions: 'Be concise', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({
        id: sessionId,
        agentId,
        workspaceId,
        name: 'Fallback Prompt',
        orderKey: 'a0'
      })
      .run()
    const context = agentSessionContextService.reserveBranchTx(dbh.db, {
      sessionId,
      runtimeKind: 'local',
      localProviderId: 'local-acp',
      nativeThreadId: 'thread-1',
      status: 'active'
    })

    const controller = new FallbackSystemPromptTracker()
    const first = controller.plan({
      systemPrompt: 'Follow repository guidelines.',
      isResume: false,
      previousHash: undefined
    })
    expect(first?.block).toContain('<agent_instructions>')
    const committedHash = controller.consumeCommitHash()
    expect(committedHash).toBeTruthy()
    agentSessionContextService.setInjectedPromptHash(context.id, committedHash!)

    const persisted = agentSessionContextService.context(context.id)
    expect(persisted?.runtimeMeta?.injectedPromptHash).toBe(committedHash)

    // Resume with the same prompt skips re-injecting the block.
    const second = controller.plan({
      systemPrompt: 'Follow repository guidelines.',
      isResume: true,
      previousHash: persisted?.runtimeMeta?.injectedPromptHash
    })
    expect(second?.block).toBeUndefined()

    // Resume with changed prompt emits a refreshed block and new hash.
    const third = controller.plan({
      systemPrompt: 'Updated instructions.',
      isResume: true,
      previousHash: persisted?.runtimeMeta?.injectedPromptHash
    })
    expect(third?.block).toContain('Updated instructions.')
    expect(third?.nextHash).not.toBe(committedHash)
    expect(dbh.db.select().from(agentSessionContextTable).all()).toHaveLength(1)
  })

  it('does not commit fallback prompt hash on runSlashCommand and delivers refreshed FACT.md on consecutive sends (F4/F5)', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cherry-acp-f4f5-'))
    const getPathSpy = vi
      .spyOn(application, 'getPath')
      .mockImplementation((key: string) => (key === 'feature.agents.data' ? tmpRoot : path.join(tmpRoot, key)))
    const pluginSpy = vi.spyOn(builtinAgentPlugins, 'isPluginToolEnabled').mockReturnValue(true)
    try {
      const workspaceId = randomUUID()
      const agentId = randomUUID()
      const sessionId = randomUUID()
      dbh.db
        .insert(agentWorkspaceTable)
        .values({ id: workspaceId, name: 'Work', type: 'user', path: tmpRoot, orderKey: 'a0' })
        .run()
      dbh.db.insert(agentProviderTable).values({ id: 'local-acp-f5', presetId: 'kimi', args: [], env: {} }).run()
      dbh.db
        .insert(agentTable)
        .values({ id: agentId, name: 'Kimi ACP', type: 'local', instructions: 'Be precise', orderKey: 'a0' })
        .run()
      dbh.db
        .insert(agentSessionTable)
        .values({ id: sessionId, agentId, workspaceId, name: 'Slash then send', orderKey: 'a0' })
        .run()
      const context = agentSessionContextService.reserveBranchTx(dbh.db, {
        sessionId,
        runtimeKind: 'local',
        localProviderId: 'local-acp-f5',
        nativeThreadId: 'thread-f5',
        status: 'active'
      })

      const agentDir = agentDataDirectoryPath(tmpRoot, agentId)
      await fs.mkdir(path.join(agentDir, 'memory'), { recursive: true })
      await fs.writeFile(path.join(agentDir, 'memory', 'FACT.md'), 'Fact A')

      const conn = new AcpConnection(
        sessionId,
        agentId,
        { runtimeId: 'preset:kimi', presetId: 'kimi', enabled: true, providerId: 'local-acp-f5', env: {}, args: [] },
        {
          kind: 'resume',
          providerId: 'local-acp-f5',
          model: { kind: 'native-default' },
          env: {},
          encryptedEnv: null,
          context
        }
      )

      const commands: unknown[] = []
      const drafts: Array<{ content: Array<{ type: string; text?: string }> }> = []
      const internals = conn as unknown as {
        session: {
          thread: { id: string }
          acp: {
            executeCommand: (draft: unknown) => Promise<{ stopReason: string }>
            runPrompt: (draft: { content: Array<{ type: string; text?: string }> }) => Promise<{ stopReason: string }>
            drainNativeTurn: () => void
          }
        }
        capabilityHost: { fallbackPrompt: FallbackSystemPromptTracker }
      }
      internals.session = {
        thread: { id: 'thread-f5' },
        acp: {
          executeCommand: async (draft) => {
            commands.push(draft)
            return { stopReason: 'end_turn' }
          },
          runPrompt: async (draft) => {
            drafts.push(draft)
            return { stopReason: 'end_turn' }
          },
          drainNativeTurn: () => {}
        }
      }
      internals.capabilityHost.fallbackPrompt.plan({
        systemPrompt: 'Updated fallback rules',
        isResume: true,
        previousHash: undefined
      })

      // F5: Running a control slash command must not commit fallback prompt hash or consume the block.
      await conn.runSlashCommand('help', '', 'req-help', 'head-1')
      expect(commands).toHaveLength(1)
      expect(agentSessionContextService.context(context.id)?.runtimeMeta?.injectedPromptHash).toBeUndefined()
      expect(internals.capabilityHost.fallbackPrompt.peekBlock()).toContain('Updated fallback rules')

      const makeMessage = (id: string, text: string) =>
        ({
          id,
          sessionId,
          role: 'user',
          data: { parts: [{ type: 'text', text }] },
          status: 'success'
        }) as unknown as AgentSessionMessageEntity

      // First real send carries BOTH fallback <agent_instructions> and <agent_identity> Fact A.
      await conn.send({ message: makeMessage('msg-1', 'hello') })
      const firstTexts = drafts[0].content.map((part) => part.text ?? '').join('\n')
      expect(firstTexts).toContain('Updated fallback rules')
      expect(firstTexts).toContain('Fact A')
      expect(agentSessionContextService.context(context.id)?.runtimeMeta?.injectedPromptHash).toBeTruthy()
      expect(agentSessionContextService.context(context.id)?.runtimeMeta?.injectedIdentityHash).toBeTruthy()

      // F4: Updating FACT.md delivers Fact B on the next turn without restarting the session.
      await fs.writeFile(path.join(agentDir, 'memory', 'FACT.md'), 'Fact B')
      await conn.send({ message: makeMessage('msg-2', 'follow up') })
      const secondTexts = drafts[1].content.map((part) => part.text ?? '').join('\n')
      expect(secondTexts).not.toContain('Updated fallback rules')
      expect(secondTexts).toContain('Fact B')

      // F4: Removing FACT.md explicitly withdraws prior facts.
      await fs.rm(path.join(agentDir, 'memory', 'FACT.md'))
      await conn.send({ message: makeMessage('msg-3', 'after clear') })
      const thirdTexts = drafts[2].content.map((part) => part.text ?? '').join('\n')
      expect(thirdTexts).toContain('Empty sections withdraw previous file contents')
      expect(thirdTexts).toContain('<facts>\n\n</facts>')
    } finally {
      pluginSpy.mockRestore()
      getPathSpy.mockRestore()
      await fs.rm(tmpRoot, { recursive: true, force: true })
    }
  })
})
