import type { LocalModelCatalog } from '@cherrystudio/provider-registry'
import { bundledLocalModels } from '@cherrystudio/provider-registry/data'
import { providerRegistryService } from '@data/services/ProviderRegistryService'
import { localLlmCapabilities } from '@shared/data/presets/localLlm'
import type { LocalModelBundleId } from '@shared/data/presets/localModel'

import { currentPlatformKey } from '../acquisition/runtimeArtifacts'
import { localModelStorageService } from './LocalModelStorageService'
import { type ChatModelRecord, LOCAL_MODEL_BUNDLES, materializeChatModel, runtimeUpgrade } from './modelBundles'

const presets = bundledLocalModels.models.filter((entry) => entry.preset)

export function currentSnapshot() {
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
    ...(snapshot.engineModels ?? []).filter((entry) => entry.plugin.target === currentPlatformKey())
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
    ...(release.engine === 'external' && { runtimeVersion: release.plugin.version }),
    capabilities: localLlmCapabilities(record.llmModel),
    engine: release.engine,
    contextSize: release.contextSize,
    weightBytes: release.files.reduce((sum, file) => sum + file.sizeBytes, 0)
  }
}

export function summarizeChatVersions({ available, installed, pending }: ReturnType<typeof chatVersions>) {
  return {
    ...(runtimeUpgrade(installed?.bundle, available?.bundle) && { runtimeUpdate: true }),
    available: summarizeRelease(available),
    installed: summarizeRelease(installed),
    pending: summarizeRelease(pending)
  }
}
