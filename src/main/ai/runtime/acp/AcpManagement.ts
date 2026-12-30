import type { RuntimeLoginHost } from '@cherrystudio/agent-runtime'
import {
  acpAuthMethods,
  advertisesAcpSubscriptionUsage,
  connectAcpManagementStdio,
  type AcpAccountReader,
  type AcpForkSessionOptions,
  type AcpManagementAgent,
  type AcpSubscriptionUsageReader
} from '@cherrystudio/agent-runtime-acp/v1'
import { localCliPresetById, type LocalAgentConfiguration, type LocalAgentModelCatalog } from '@shared/ai/localAgent'

import { AgentSessionForkError } from '../fork'
import { acpError } from './acpError'
import { acpModelSelection, resolveAcpLaunch, resolveAcpModelLaunch } from './acpLaunch'
import { acpPreset } from './acpPresets'
import { AcpProcess } from './AcpProcess'
import { acpProtocolInfo, acpPublicAuthMethods } from './acpSessionInfo'

const connectManagementStdio = (
  stdin: Parameters<typeof connectAcpManagementStdio>[0],
  stdout: Parameters<typeof connectAcpManagementStdio>[1],
  info: Parameters<typeof connectAcpManagementStdio>[2],
  confirmLoginInBrowser?: Parameters<typeof connectAcpManagementStdio>[3],
  harness?: NonNullable<Parameters<typeof connectAcpManagementStdio>[4]>['harness']
) =>
  connectAcpManagementStdio(stdin, stdout, info, confirmLoginInBrowser, {
    authCapabilities: { terminal: true },
    ...(harness && { harness })
  })

export class AcpManagement {
  private readonly process = new AcpProcess()
  private readonly controller = new AbortController()
  private closeSession?: () => Promise<unknown>

  constructor(private readonly config: LocalAgentConfiguration) {}

  check(cwd: string) {
    return this.run(cwd, resolveAcpLaunch, (agent) => acpProtocolInfo(agent.response, agent.forkCapabilities))
  }

  resolveTerminalAuth(cwd: string, methodId: string) {
    return this.run(
      cwd,
      (config, signal) => resolveAcpLaunch(config, signal, 'account'),
      (agent, launch) => {
        const method = acpAuthMethods(agent.response).find((item) => item.id === methodId)
        if (!method) throw new Error('Unsupported authentication method')
        if (method.type !== 'terminal' || method.legacy) {
          throw new Error('This authentication method does not support ACP terminal launch')
        }
        return { launch, method }
      }
    )
  }

  authenticate(cwd: string, methodId: string, confirmLoginInBrowser: RuntimeLoginHost['confirmBrowser']) {
    return this.run(
      cwd,
      resolveAcpLaunch,
      (agent) => agent.authenticate(methodId),
      (stdin, stdout, info) => connectManagementStdio(stdin, stdout, info, confirmLoginInBrowser)
    )
  }

  logout(cwd: string) {
    return this.run(cwd, resolveAcpLaunch, (agent) => agent.logout())
  }

  forkSession(
    cwd: string,
    sessionId: string,
    options?: AcpForkSessionOptions,
    signal?: AbortSignal
  ): Promise<{ sessionId: string }> {
    return this.run(cwd, resolveAcpLaunch, async (agent) => {
      if (!agent.forkSession) throw new AgentSessionForkError('runtime_unsupported')
      const result = await agent.forkSession(cwd, sessionId, options, signal)
      this.closeSession = result.closeSession
      return { sessionId: result.sessionId }
    })
  }

  listModels(cwd: string): Promise<LocalAgentModelCatalog> {
    return this.run(cwd, resolveAcpModelLaunch, async (agent, launch) => {
      const id = this.config.presetId
      const preset = acpPreset(id)
      const { models, activeModel, closeSession } = await agent.readModels(cwd, {
        read: preset?.readModelCatalog,
        legacyModes: id ? localCliPresetById.get(id)?.legacyModes : undefined
      })
      this.closeSession = closeSession
      const implicit = acpModelSelection(this.config, launch).implicit
      return {
        models,
        activeModel: activeModel ?? (implicit ? { id: implicit } : undefined),
        authMethods: acpPublicAuthMethods(agent.response),
        ...(agent.response.agentCapabilities?.auth?.logout != null && { logout: true as const }),
        ...(advertisesAcpSubscriptionUsage(agent.response) && { subscriptionUsage: true })
      }
    })
  }

  readSubscriptionUsage(cwd: string, reader: AcpSubscriptionUsageReader) {
    return this.run(
      cwd,
      (config, signal) => resolveAcpLaunch(config, signal, 'account'),
      (agent, launch) =>
        agent.readSubscriptionUsage(reader, { env: launch.env, model: this.config.nativeModel ?? launch.nativeModel })
    )
  }

  readAccount(cwd: string, read: AcpAccountReader, args?: readonly string[]) {
    return this.run(
      cwd,
      async (config, signal) => {
        const launch = await resolveAcpLaunch(config, signal, 'account')
        return args ? { ...launch, args: [...args] } : launch
      },
      (agent, launch) => agent.readAccount(read, launch)
    )
  }

  close(): Promise<void> {
    this.controller.abort()
    return this.process.close(this.closeSession)
  }

  private async run<T>(
    cwd: string,
    resolveLaunch: typeof resolveAcpModelLaunch,
    operation: (agent: AcpManagementAgent, launch: Awaited<ReturnType<typeof resolveAcpModelLaunch>>) => Promise<T> | T,
    connect: typeof connectManagementStdio = connectManagementStdio
  ): Promise<T> {
    try {
      const signal = this.controller.signal
      const launch = await resolveLaunch(this.config, signal)
      const protocol = acpPreset(this.config.presetId)?.protocol
      const staticHarness = typeof protocol === 'object' ? protocol : undefined
      const client = await this.process.open(this.config, launch, cwd, signal, (stdin, stdout, info) =>
        connect(stdin, stdout, info, undefined, staticHarness)
      )
      return await operation(await client.initialize(), launch)
    } catch (error) {
      throw acpError(error, this.process.stderr)
    }
  }
}

export async function authenticateLocalAcp(
  config: LocalAgentConfiguration,
  cwd: string,
  methodId: string,
  confirmLoginInBrowser: RuntimeLoginHost['confirmBrowser'],
  signal: AbortSignal
) {
  signal.throwIfAborted()
  const management = new AcpManagement(config)
  const cancel = () => {
    void management.close().catch(() => {})
  }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    await management.authenticate(cwd, methodId, confirmLoginInBrowser)
  } finally {
    signal.removeEventListener('abort', cancel)
    await management.close()
  }
}
