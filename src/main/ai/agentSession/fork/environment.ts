import { lstatSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'

import * as z from 'zod'

import { application } from '@application'
import type { AgentSessionForkService, ProvisionedForkEnvironment } from '@data/services/AgentSessionForkService'
import {
  agentWorkspaceEnvironmentService,
  normalizeEnvironmentPath
} from '@data/services/AgentWorkspaceEnvironmentService'
import type { ForkProvisioning } from '@main/ai/agents/WorkspaceEnvironmentService'
import { AgentSessionForkError } from '@main/ai/runtime/fork'
import type { AgentSessionForkTargetEnvironment } from '@shared/ipc/schemas/ai'
import { AbsoluteFilePathSchema } from '@shared/types/file'

import { type AgentSessionForkResources, writeForkResources } from './resources'

const protectedCheckoutState = z.object({
  preserveChangesOnRollback: z.literal(true),
  rollbackHeadOid: z.string().min(1)
})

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
  source: { workspace: { path: string }; environment: ReturnType<AgentSessionForkService['read']>['environment'] },
  target: Extract<AgentSessionForkTargetEnvironment, { kind: 'provision' }>,
  operation: ForkProvisioning,
  resources: AgentSessionForkResources,
  operationId: string,
  reservations: DisposableStack,
  protectedCheckout = false
): Promise<ProvisionedForkEnvironment> {
  const { pluginId, provisionerId } = target
  async function prepareDirectory(path: string, state: unknown) {
    const directory = AbsoluteFilePathSchema.parse(normalizeEnvironmentPath(path))
    const validated = await operation.validateState(state)
    if (protectedCheckout) protectedCheckoutState.parse(validated)
    operation.signal.throwIfAborted()
    if (resources.provisionedEnvironment) throw new AgentSessionForkError('workspace_changed')
    assertUnclaimed(directory)
    reservations.defer(application.get('AgentWorkspaceStorageService').reserveEnvironmentPath(directory))
    const journal: EnvironmentJournal = {
      pluginId,
      provisionerId,
      path: directory,
      state: z.json().parse(state),
      ...(protectedCheckout && { protectedCheckout: true })
    }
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
    operation.signal.throwIfAborted()
    return {
      async checkpoint(next: unknown) {
        await operation.validateState(next)
        if (resources.provisionedEnvironment !== journal) throw new AgentSessionForkError('workspace_changed')
        journal.state = z.json().parse(next)
        await writeForkResources(resources)
      }
    }
  }

  operation.signal.throwIfAborted()
  const result = await operation.provision({
    parentPath: source.workspace.path,
    environment: source.environment,
    options: target.options,
    operationId,
    prepareDirectory
  })
  const directory = AbsoluteFilePathSchema.parse(normalizeEnvironmentPath(result.path))
  const journal = resources.provisionedEnvironment
  const state = await operation.validateState(result.state)
  if (protectedCheckout) protectedCheckoutState.extend({ rollbackAdminIdentity: z.string().min(1) }).parse(state)
  if (!journal?.identity || journal.path !== directory || forkDirectoryIdentity(directory) !== journal.identity)
    throw new AgentSessionForkError('workspace_changed')
  assertUnclaimed(directory)
  journal.state = z.json().parse(result.state)
  await writeForkResources(resources)
  operation.signal.throwIfAborted()
  return {
    pluginId,
    provisionerId,
    path: directory,
    name: result.name,
    provisionerStateJson: JSON.stringify(z.json().parse(state)),
    entityWrites: result.entityWrites
  }
}

export async function rollbackForkEnvironment(
  environment: EnvironmentJournal,
  operation: ForkProvisioning
): Promise<void> {
  const state = await operation.validateState(environment.state)
  if (environment.protectedCheckout) protectedCheckoutState.parse(state)
  assertUnclaimed(environment.path)
  const identity = forkDirectoryIdentity(environment.path)
  // A missing directory does not release other resources acquired after prepareDirectory.
  if (!identity && !environment.identity) return
  if (identity && identity !== environment.identity) throw new AgentSessionForkError('workspace_changed')
  await operation.rollback({ path: environment.path, state, ...(!identity && { directoryMissing: true }) })
}
