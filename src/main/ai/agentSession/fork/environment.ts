import { lstatSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'

import * as z from 'zod'

import { application } from '@application'
import type { CallContext } from '@cherrystudio/plugin-sdk/server'
import { agentWorkspaceProvisionerToken } from '@cherrystudio/plugin-sdk/server/agent'
import type { AgentSessionForkService, ProvisionedForkEnvironment } from '@data/services/AgentSessionForkService'
import {
  agentWorkspaceEnvironmentService,
  normalizeEnvironmentPath
} from '@data/services/AgentWorkspaceEnvironmentService'
import { validateProvisionerInput } from '@main/ai/agents/WorkspaceEnvironmentService'
import { AgentSessionForkError } from '@main/ai/runtime/fork'
import type { AgentSessionForkTargetEnvironment } from '@shared/ipc/schemas/ai'
import { AbsoluteFilePathSchema } from '@shared/types/file'

import { type AgentSessionForkResources, writeForkResources } from './resources'

function getProvider(pluginId: string, provisionerId: string) {
  const provider = application
    .get('PluginRegistryService')
    .getProvider(agentWorkspaceProvisionerToken, provisionerId, pluginId)
  if (!provider) throw new AgentSessionForkError('workspace_changed')
  return provider
}

type EnvironmentJournal = NonNullable<AgentSessionForkResources['provisionedEnvironment']>

export function forkDirectoryIdentity(path: string): string | undefined {
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (!info) return undefined
  if (!info.isDirectory() || !info.ino) throw new AgentSessionForkError('workspace_changed')
  return [info.dev, info.ino, info.birthtimeNs].join(':')
}

function assertUnclaimed(path: string) {
  if (
    agentWorkspaceEnvironmentService.hasTrackedPath(path) ||
    agentWorkspaceEnvironmentService.isClaimedByWorkspace(path)
  ) {
    throw new AgentSessionForkError('workspace_changed')
  }
}

export async function provisionForkEnvironment(
  source: ReturnType<AgentSessionForkService['read']>,
  target: Extract<AgentSessionForkTargetEnvironment, { kind: 'provision' }>,
  ctx: CallContext,
  resources: AgentSessionForkResources,
  operationId: string,
  reservations: DisposableStack
): Promise<ProvisionedForkEnvironment> {
  const { pluginId, provisionerId } = target
  const provider = getProvider(pluginId, provisionerId)
  const options = await validateProvisionerInput(provider.optionsSchema, target.options)
  if (!options.ok) throw new AgentSessionForkError('operation_failed', options.message)
  const parentPath = source.workspace.path
  if (!(await provider.isApplicable({ parentPath }, ctx))) throw new AgentSessionForkError('workspace_changed')
  const environment = source.environment
  let environmentState: unknown
  if (environment?.pluginId === pluginId && environment.provisionerId === provisionerId) {
    const state = await validateProvisionerInput(
      provider.stateSchema,
      agentWorkspaceEnvironmentService.getProvisionerState(environment.id)
    )
    if (!state.ok) throw new AgentSessionForkError('workspace_changed')
    environmentState = state.value
  }
  async function prepareDirectory(path: string, state: unknown) {
    const directory = AbsoluteFilePathSchema.parse(normalizeEnvironmentPath(path))
    const initial = await validateProvisionerInput(provider.stateSchema, state)
    if (!initial.ok) throw new AgentSessionForkError('operation_failed', initial.message)
    ctx.signal.throwIfAborted()
    if (resources.provisionedEnvironment) throw new AgentSessionForkError('workspace_changed')
    assertUnclaimed(directory)
    reservations.defer(application.get('AgentWorkspaceStorageService').reserveEnvironmentPath(directory))
    const journal: EnvironmentJournal = { pluginId, provisionerId, path: directory, state: z.json().parse(state) }
    resources.provisionedEnvironment = journal
    try {
      await writeForkResources(resources)
      await mkdir(directory)
    } catch (error) {
      // Failed exclusive creation never conveys ownership of an existing directory.
      delete resources.provisionedEnvironment
      throw error
    }
    journal.identity = forkDirectoryIdentity(directory)
    if (!journal.identity) throw new AgentSessionForkError('workspace_changed')
    await writeForkResources(resources)
    ctx.signal.throwIfAborted()
    return {
      async checkpoint(next: unknown) {
        const validated = await validateProvisionerInput(provider.stateSchema, next)
        if (!validated.ok) throw new AgentSessionForkError('operation_failed', validated.message)
        if (resources.provisionedEnvironment !== journal) throw new AgentSessionForkError('workspace_changed')
        journal.state = z.json().parse(next)
        await writeForkResources(resources)
      }
    }
  }

  ctx.signal.throwIfAborted()
  const result = await provider.provision(
    {
      parentPath,
      options: options.value,
      source: { kind: 'fork', workingDirectory: environment?.path ?? parentPath, environmentState, prepareDirectory },
      onProgress: (progress) =>
        application.get('IpcApiService').broadcast('agent.workspace.environment.progress', { operationId, progress })
    },
    ctx
  )
  const directory = AbsoluteFilePathSchema.parse(normalizeEnvironmentPath(result.path))
  const journal = resources.provisionedEnvironment
  const state = await validateProvisionerInput(provider.stateSchema, result.state)
  if (!state.ok) throw new AgentSessionForkError('operation_failed', state.message)
  if (!journal?.identity || journal.path !== directory || forkDirectoryIdentity(directory) !== journal.identity)
    throw new AgentSessionForkError('workspace_changed')
  assertUnclaimed(directory)
  journal.state = z.json().parse(result.state)
  await writeForkResources(resources)
  ctx.signal.throwIfAborted()
  return {
    pluginId,
    provisionerId,
    path: directory,
    name: result.name,
    provisionerStateJson: JSON.stringify(z.json().parse(state.value)),
    entityWrites: result.entityWrites
  }
}

export async function rollbackForkEnvironment(environment: EnvironmentJournal, ctx: CallContext): Promise<void> {
  const provider = getProvider(environment.pluginId, environment.provisionerId)
  const state = await validateProvisionerInput(provider.stateSchema, environment.state)
  if (!state.ok) throw new AgentSessionForkError('operation_failed', state.message)
  assertUnclaimed(environment.path)
  const identity = forkDirectoryIdentity(environment.path)
  if (!identity) return
  if (identity !== environment.identity) throw new AgentSessionForkError('workspace_changed')
  await provider.rollback(
    { path: environment.path, state: state.value },
    { ...ctx, signal: new AbortController().signal }
  )
}
