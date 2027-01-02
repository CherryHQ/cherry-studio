import { randomUUID } from 'node:crypto'

import { loggerService } from '@logger'

import { AutomationProvider } from './providers/AutomationProvider'
import { BuiltinDomainProvider } from './providers/BuiltinDomainProvider'
import { ExternalMcpProvider } from './providers/ExternalMcpProvider'
import { RedactionProvider } from './providers/RedactionProvider'
import { RemoteMcpSkillsProvider } from './providers/RemoteMcpSkillsProvider'
import { SkillsProvider } from './providers/SkillsProvider'
import { SessionMcpGateway } from './SessionMcpGateway'
import {
  CHERRY_GATEWAY_SERVER_NAME,
  type IssueSessionMcpGatewayInput,
  type SessionMcpCapabilityProvider,
  type SessionMcpGatewayLease
} from './types'

const logger = loggerService.withContext('InternalMcpGatewayRegistry')

export const INTERNAL_MCP_ROUTE_PREFIX = '/v1/internal/mcp/'

export interface ScopedMcpCredentialIssuer {
  createScopedCredential(scope: {
    readonly kind: 'mcp-session'
    readonly leaseId: string
    readonly path: `/v1/internal/mcp/${string}`
    readonly agentSessionId: string
    readonly agentId: string
  }): Promise<{ baseUrl: string; apiKey: string; dispose: () => void }>
}

interface ActiveGatewayEntry {
  readonly gateway: SessionMcpGateway
  readonly dispose: () => Promise<void>
}

function buildDefaultProviders(input: IssueSessionMcpGatewayInput): SessionMcpCapabilityProvider[] {
  const permissionMode = input.permissionMode ?? (() => undefined)
  const providers: SessionMcpCapabilityProvider[] = [
    new BuiltinDomainProvider({
      sessionId: input.sessionId,
      agentId: input.agentId,
      headless: input.headless,
      selectedKnowledgeBaseIds: input.selectedKnowledgeBaseIds ?? [],
      getSelectedKnowledgeBaseIds: input.getSelectedKnowledgeBaseIds
    }),
    new AutomationProvider({
      sessionId: input.sessionId,
      agentId: input.agentId,
      permissionMode,
      isBrowserAllowed: input.isBrowserAllowed,
      isBrowserReadOnly: input.isBrowserReadOnly,
      isComputerAllowed: input.isComputerAllowed
    })
  ]

  if (input.includeRedaction) {
    providers.push(
      new RedactionProvider({
        sessionId: input.sessionId,
        agentId: input.agentId,
        signal: input.signal,
        permissionMode,
        turnSignal: input.turnSignal
      })
    )
  }

  providers.push(
    new ExternalMcpProvider({
      sessionId: input.sessionId,
      agentId: input.agentId
    }),
    new RemoteMcpSkillsProvider({
      sessionId: input.sessionId,
      agentId: input.agentId
    })
  )

  if (input.includeSkillBridge) {
    const fallbackSkills = input.attachedSkills ?? []
    const getSkills = input.getAttachedSkills ?? (() => fallbackSkills)
    if (input.getAttachedSkills || fallbackSkills.length > 0) {
      providers.push(
        new SkillsProvider({
          includeSkillBridge: true,
          getSkills
        })
      )
    }
  }

  return providers
}

/**
 * Registry owning live per-session MCP gateways exposed on `ApiGatewayService (surface: 'internal')`.
 * Returns `undefined` when a session has no active Cherry capabilities so blank Base sessions
 * inject 0 MCP servers and never spin up the internal listener.
 */
export class InternalMcpGatewayRegistry {
  private readonly entries = new Map<string, ActiveGatewayEntry>()
  private closed = false

  constructor(private readonly credentialIssuer?: ScopedMcpCredentialIssuer) {}

  async issueLease(
    input: IssueSessionMcpGatewayInput,
    issuerOverride?: ScopedMcpCredentialIssuer
  ): Promise<SessionMcpGatewayLease | undefined> {
    if (this.closed) return undefined
    input.signal.throwIfAborted()

    const providers = input.providers ? [...input.providers] : buildDefaultProviders(input)
    const hasPotential =
      input.forceCreate === true || providers.some((provider) => provider.hasPotentialTools?.() ?? true)

    if (!hasPotential) {
      await Promise.allSettled(providers.map((provider) => Promise.resolve(provider.dispose?.())))
      return undefined
    }

    const issuer = issuerOverride ?? this.credentialIssuer
    if (!issuer) {
      await Promise.allSettled(providers.map((provider) => Promise.resolve(provider.dispose?.())))
      throw new Error('Internal MCP gateway credential issuer is unavailable')
    }

    const leaseId = randomUUID()
    const path = `${INTERNAL_MCP_ROUTE_PREFIX}${leaseId}` as `/v1/internal/mcp/${string}`
    const credential = await issuer.createScopedCredential({
      kind: 'mcp-session',
      leaseId,
      path,
      agentSessionId: input.sessionId,
      agentId: input.agentId
    })

    if (this.closed || input.signal.aborted) {
      credential.dispose()
      await Promise.allSettled(providers.map((provider) => Promise.resolve(provider.dispose?.())))
      input.signal.throwIfAborted()
      return undefined
    }

    const gateway = new SessionMcpGateway({
      leaseId,
      sessionId: input.sessionId,
      agentId: input.agentId,
      headless: input.headless,
      signal: input.signal,
      turnSignal: input.turnSignal,
      permissionMode: input.permissionMode ?? (() => undefined),
      providers,
      wireServerName: input.wireServerName,
      capabilityTier: input.capabilityTier,
      metaToolThreshold: input.metaToolThreshold
    })

    let disposePromise: Promise<void> | undefined
    const onAbort = () => void dispose()
    const dispose = (): Promise<void> => {
      if (disposePromise) return disposePromise
      input.signal.removeEventListener('abort', onAbort)
      this.entries.delete(leaseId)
      credential.dispose()
      disposePromise = gateway.dispose()
      return disposePromise
    }

    this.entries.set(leaseId, { gateway, dispose })
    input.signal.addEventListener('abort', onAbort, { once: true })

    return {
      serverName: CHERRY_GATEWAY_SERVER_NAME,
      leaseId,
      url: `${credential.baseUrl}${path}`,
      token: credential.apiKey,
      headers: { Authorization: `Bearer ${credential.apiKey}` },
      listApprovedToolNames: () => gateway.listApprovedToolNames(),
      resolveToolDisplayInfo: (wireName) => gateway.resolveToolDisplayInfo(wireName),
      hasActiveSseSubscriber: () => gateway.hasActiveSseSubscriber(),
      notifyToolsChanged: () => gateway.notifyToolsChanged(),
      updateSelectedKnowledgeBaseIds: (ids) => gateway.updateSelectedKnowledgeBaseIds(ids),
      dispose
    }
  }

  async handleRequest(leaseId: string, request: Request, parsedBody?: unknown): Promise<Response> {
    if (this.closed) {
      return Response.json({ error: 'Internal MCP gateway is closed' }, { status: 503 })
    }
    const entry = this.entries.get(leaseId)
    if (!entry) {
      return Response.json({ error: 'MCP gateway lease not found' }, { status: 404 })
    }
    return entry.gateway.handleRequest(request, parsedBody)
  }

  get size(): number {
    return this.entries.size
  }

  /** Close every active session gateway and SSE stream before the HTTP listener shuts down. */
  async closeAll(): Promise<void> {
    this.closed = true
    const entries = [...this.entries.values()]
    this.entries.clear()
    await Promise.allSettled(entries.map((entry) => entry.dispose()))
    if (entries.length > 0) {
      logger.info('Closed internal session MCP gateways', { count: entries.length })
    }
  }

  /** Re-enable issuing leases after a service restart (primarily for tests). */
  reopen(): void {
    this.closed = false
  }
}
