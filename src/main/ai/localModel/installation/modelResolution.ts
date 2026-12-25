import { LocalModelReleaseSchema, type LocalModelCatalog } from '@cherrystudio/provider-registry'
import { bundledLocalModels } from '@cherrystudio/provider-registry/data'
import { providerRegistryService } from '@data/services/ProviderRegistryService'
import { localLlmCapabilities } from '@shared/data/presets/localLlm'
import type { LocalModelBundleId } from '@shared/data/presets/localModel'

import { currentPlatformKey } from '../acquisition/runtimeArtifacts'
import { localModelStorageService } from './LocalModelStorageService'
import {
  type ChatBundle,
  describeChatBundle,
  type ChatModelRecord,
  LOCAL_MODEL_BUNDLES,
  materializeChatModel,
  runtimeUpgrade
} from './modelBundles'

const presets = bundledLocalModels.models.filter((entry) => entry.preset)

export function currentSnapshot(): LocalModelCatalog {
  return providerRegistryService.getLocalModels() ?? bundledLocalModels
}

// Stable bundle identities keep idle installers reusable until the registry snapshot changes.
const projections = new WeakMap<LocalModelCatalog, ReadonlyMap<string, ChatModelRecord>>()

export function chatCandidates(snapshot = currentSnapshot()) {
  const existing = projections.get(snapshot)
  if (existing) return existing
  const records = new Map<string, ChatModelRecord>()
  for (const entry of [
    ...presets,
    ...snapshot.models,
    ...(snapshot.engineModels ?? []).filter((entry) => entry.runtime.target === currentPlatformKey())
  ]) {
    if (!Object.hasOwn(LOCAL_MODEL_BUNDLES, entry.id)) records.set(entry.id, materializeChatModel(entry))
  }
  projections.set(snapshot, records)
  return records
}

export function chatVersions(id: LocalModelBundleId, candidates = chatCandidates()) {
  return {
    available: candidates.get(id),
    installed: localModelStorageService.getInstallation(id),
    pending: localModelStorageService.getPendingInstallation(id)
  }
}

export function displayedChat({ installed, pending, available }: ReturnType<typeof chatVersions>) {
  return installed ?? pending ?? available
}

function summarizeRelease(record?: ChatModelRecord) {
  if (!record) return undefined
  const { releaseId, release } = record.bundle
  return {
    releaseId,
    ...('runtime' in release && { runtimeVersion: release.runtime.version }),
    capabilities: localLlmCapabilities(record.llmModel),
    engine: release.engine,
    contextSize: release.contextSize,
    weightBytes: release.files.reduce((sum, file) => sum + file.sizeBytes, 0)
  }
}

// Runtime-only updates keep the installed model and its options even when its catalog entry changes.
export function resolveRuntimeUpdate(installed?: ChatBundle, available?: ChatBundle) {
  const current = installed?.release
  if (!installed || !current || !('runtime' in current)) return
  const line = current.runtime.version.split('.').slice(0, 2).join('.') + '.'
  const archive = providerRegistryService
    .getLocalRuntimes()
    ?.engineRuntimes.find((item) => item.engine === current.engine && item.target === current.runtime.target)
  const next =
    archive ??
    (available && 'runtime' in available.release && available.release.engine === current.engine
      ? available.release.runtime
      : undefined)
  if (!next || !next.version.startsWith(line)) return
  const parsed = LocalModelReleaseSchema.safeParse({ ...current, runtime: next })
  if (!parsed.success) return
  return runtimeUpgrade(installed, materializeChatModel(parsed.data).bundle)
}

export function summarizeChatVersions(
  { available, installed, pending }: ReturnType<typeof chatVersions>,
  upgrade: ChatBundle | undefined
) {
  return {
    ...(upgrade &&
      'runtime' in upgrade.release && { runtimeUpdate: true, runtimeUpdateVersion: upgrade.release.runtime.version }),
    available: summarizeRelease(available ?? (upgrade && describeChatBundle(upgrade))),
    installed: summarizeRelease(installed),
    pending: summarizeRelease(pending)
  }
}
