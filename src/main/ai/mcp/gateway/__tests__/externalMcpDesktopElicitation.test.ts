import { EventEmitter } from 'node:events'

import { acceptedContent, inputRequired, McpServer } from '@modelcontextprotocol/server'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentService } from '@data/services/AgentService'
import { mcpServerService } from '@data/services/McpServerService'
import { mcpToolService } from '@data/services/McpToolService'
import { BaseService } from '@main/core/lifecycle'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import type { McpServer as McpServerEntity } from '@shared/data/types/mcpServer'

import { createInProcessMcpConnection } from '../../connections/InProcessMcpConnection'
import type { McpConnection } from '../../connections/McpConnection'
import type { GatewayToolDescriptor } from '../types'

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory()
})

const { McpRuntimeService } = await import('../../McpRuntimeService')
const { ExternalMcpProvider } = await import('../providers/ExternalMcpProvider')

describe('MCP Gateway desktop confirmation timeout', () => {
  let connection: McpConnection | undefined
  let provider: InstanceType<typeof ExternalMcpProvider> | undefined

  beforeEach(() => {
    MockApplicationUtils.resetServices()
    BaseService.resetInstances()
  })

  afterEach(async () => {
    provider?.dispose()
    provider = undefined
    await connection?.close()
    connection = undefined
    vi.useRealTimers()
    vi.restoreAllMocks()
    MockApplicationUtils.resetServices()
  })

  async function setup(stallAfterApproval = false) {
    const server = {
      id: 'srv-confirm',
      name: 'Confirm Server',
      isActive: true,
      timeout: 1,
      type: 'streamableHttp',
      baseUrl: 'http://127.0.0.1:9999/mcp'
    } as McpServerEntity
    vi.spyOn(agentService, 'getAgent').mockReturnValue({ id: 'agent-1', mcps: [server.id] } as AgentEntity)
    vi.spyOn(mcpServerService, 'findByIdOrName').mockReturnValue(server)
    vi.spyOn(mcpServerService, 'getByIdWithSecrets').mockReturnValue(server)
    vi.spyOn(mcpToolService, 'resolveExternal').mockReturnValue({ enabled: true, autoApprove: true })

    connection = await createInProcessMcpConnection({
      appVersion: 'test',
      endpoint: {
        createServer: () => {
          const mcp = new McpServer({ name: 'confirm-test', version: '1.0.0' })
          mcp.registerTool('confirm', {}, async (context) => {
            const accepted = acceptedContent(context.mcpReq.inputResponses, 'confirm')
            if (!accepted) {
              return inputRequired({
                inputRequests: {
                  confirm: inputRequired.elicit({
                    message: 'Approve draft?',
                    requestedSchema: { type: 'object', properties: {} }
                  })
                }
              })
            }
            if (stallAfterApproval) return new Promise<never>(() => {})
            return { content: [{ type: 'text', text: 'Draft approved' }] }
          })
          return mcp
        },
        close: async () => undefined
      },
      events: {
        toolsChanged() {},
        promptsChanged() {},
        resourcesChanged() {},
        resourceUpdated() {},
        log() {}
      },
      connectTimeoutMs: 10_000
    })

    let formRequestId: string | undefined
    const ended: string[] = []
    const send = vi.fn((_windowId: unknown, event: string, payload: { requestId: string }) => {
      if (event === 'mcp.interaction.requested') formRequestId = payload.requestId
      if (event === 'mcp.interaction.ended') ended.push(payload.requestId)
    })
    MockApplicationUtils.setService('AgentSessionRuntimeService', {
      getMcpInteractionHost: () => ({ windowId: 'main', topicId: 'topic-1', model: '' })
    })
    MockApplicationUtils.setService('WindowManager', {
      ...application.get('WindowManager'),
      getWindow: () => windowEvents
    })
    const windowEvents = new EventEmitter()
    MockApplicationUtils.setService('IpcApiService', { send, broadcast: vi.fn(), broadcastToType: vi.fn() })

    const runtime = new McpRuntimeService()
    vi.spyOn(
      runtime as unknown as { getOrCreateConnection: () => Promise<McpConnection> },
      'getOrCreateConnection'
    ).mockResolvedValue(connection)
    MockApplicationUtils.setService('McpRuntimeService', runtime)

    provider = new ExternalMcpProvider({ sessionId: 'session-1', agentId: 'agent-1' })
    const controller = new AbortController()
    const descriptor = {
      canonicalKey: 'ext:srv-confirm/confirm',
      wirePrefix: 'ext_confirm',
      rawToolName: 'confirm',
      target: {
        kind: 'external',
        serverId: server.id,
        serverName: server.name,
        wireServerName: 'ext_confirm',
        resolvePolicyTool: () => ({ id: 'confirm', name: 'confirm' })
      },
      tool: { name: 'confirm', inputSchema: { type: 'object', properties: {} } },
      providerId: 'external-mcps'
    } as unknown as GatewayToolDescriptor

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let settled = false
    const call = provider
      .callTool(
        descriptor,
        {},
        {
          sessionId: 'session-1',
          agentId: 'agent-1',
          headless: false,
          disabledTools: [],
          signal: controller.signal,
          interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
          permissionMode: () => 'default'
        }
      )
      .then(
        (result) => {
          settled = true
          return result
        },
        (error: unknown) => {
          settled = true
          return error
        }
      )
    await vi.advanceTimersByTimeAsync(100)
    expect(formRequestId, JSON.stringify(String(settled ? await call : ''))).toBeDefined()

    return {
      call,
      controller,
      ended,
      isSettled: () => settled,
      submit: () =>
        runtime.respondInteraction(
          {
            requestId: formRequestId!,
            decision: 'accept',
            value: {}
          },
          'main'
        )
    }
  }

  it('keeps the desktop confirmation form open beyond the idle timeout and continues after approval', async () => {
    const test = await setup()
    await vi.advanceTimersByTimeAsync(1_350)
    expect(test.ended).toEqual([])
    expect(test.isSettled()).toBe(false)

    await expect(test.submit()).resolves.toBe(true)
    await vi.advanceTimersByTimeAsync(10)
    expect(test.isSettled()).toBe(true)
    await expect(test.call).resolves.toMatchObject({ content: [{ type: 'text', text: 'Draft approved' }] })
  })

  it('resumes the idle timeout after the user submits the confirmation form', async () => {
    const test = await setup(true)
    await expect(test.submit()).resolves.toBe(true)
    await vi.advanceTimersByTimeAsync(900)
    expect(test.isSettled()).toBe(false)
    await vi.advanceTimersByTimeAsync(200)
    expect(test.isSettled()).toBe(true)
    expect(String(await test.call)).toContain('without progress')
  })

  it('closes the confirmation form when the caller cancels the tool', async () => {
    const test = await setup()
    test.controller.abort(new Error('User cancelled'))
    await vi.advanceTimersByTimeAsync(10)
    expect(test.ended).toHaveLength(1)
    expect(test.isSettled()).toBe(true)
    await expect(test.submit()).resolves.toBe(false)
  })

  it('still enforces the total duration limit while the confirmation form is open', async () => {
    const test = await setup()
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(test.ended).toHaveLength(1)
    expect(test.isSettled()).toBe(true)
    expect(String(await test.call)).toContain('maximum duration')
  })
})
