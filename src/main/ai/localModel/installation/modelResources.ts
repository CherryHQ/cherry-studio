import { loggerService } from '@logger'
import type { LocalModelStatusSnapshot } from '@shared/data/presets/localModel'

import { requiredArtifacts } from '../runtime/modelRuntime'
import { localModelStorageService } from './LocalModelStorageService'
import type { ChatBundle, ModelBundle } from './modelBundles'
import { runtimeArtifactManager, type RuntimeInstallPlan } from './RuntimeArtifactManager'

export function isBundleSupported(bundle: ModelBundle) {
  return requiredArtifacts(bundle.runtime).every((id) => runtimeArtifactManager.isSupported(id))
}

export function runtimeReady(bundle: ModelBundle) {
  return requiredArtifacts(bundle.runtime).every((id) => runtimeArtifactManager.isReady(id))
}

/** A missing video decoder only blocks requests that actually contain video. */
export function chatRuntimeDir(bundle: ChatBundle, needsVideo: boolean) {
  const ready = requiredArtifacts(bundle.runtime, needsVideo).every((id) => runtimeArtifactManager.isReady(id))
  return ready && localModelStorageService.isCommitted(bundle) && isBundleSupported(bundle)
    ? localModelStorageService.resolveInstalledDir(bundle)
    : null
}

export function chatDownloadSize(
  bundle: ChatBundle,
  plans: readonly RuntimeInstallPlan[],
  pending = localModelStorageService.pendingBundleFiles(bundle)
) {
  const weights = localModelStorageService.remainingWeightBytes(bundle, pending)
  if (weights === undefined) return undefined
  const runtime = runtimeArtifactManager.downloadSize(plans)
  if (!runtime) return undefined
  const projector =
    localModelStorageService.remainingWeightBytes(
      bundle,
      pending.filter((file) => file.key === 'projector')
    ) ?? 0
  return {
    weights,
    archives: runtime.archives,
    extracted: runtime.extracted,
    downloadPlan: { ...runtime.breakdown, projector, weights: weights - projector }
  }
}

const logger = loggerService.withContext('modelResources')
const incompleteLogged = new Set<string>()

export type InstallationInterruption = { revision: string } & (
  | { kind: 'cancelled' }
  | { kind: 'failed'; detail: Pick<LocalModelStatusSnapshot, 'errorCode' | 'errorDetail'> }
)

export function bundleRevision(bundle: ModelBundle) {
  return bundle.task === 'llm' ? bundle.releaseId : bundle.id
}

export function getBundleStatus(
  bundle: ModelBundle,
  last?: InstallationInterruption
): Omit<LocalModelStatusSnapshot, 'percent'> {
  if (!isBundleSupported(bundle)) return { status: 'unsupported' }
  const interruption = last?.revision === bundleRevision(bundle) ? last : undefined
  if (interruption?.kind === 'failed') return { status: 'error', ...interruption.detail }
  const state = localModelStorageService.scanBundleFiles(bundle)
  if (state.status !== 'incomplete') incompleteLogged.delete(bundle.id)
  switch (state.status) {
    case 'installed':
      return localModelStorageService.isCommitted(bundle) && runtimeReady(bundle)
        ? { status: 'ready' }
        : { status: 'not_downloaded', hintCode: 'missing_shared_runtime' }
    case 'incomplete':
      if (
        interruption?.kind === 'cancelled' ||
        (bundle.task === 'llm' && !localModelStorageService.isCommitted(bundle))
      )
        return { status: 'not_downloaded' }
      if (!incompleteLogged.has(bundle.id)) {
        logger.warn('local model files are incomplete', { bundle: bundle.id, missing: state.missingFiles })
        incompleteLogged.add(bundle.id)
      }
      return { status: 'error', errorCode: 'incomplete_cache' }
    default:
      return { status: 'not_downloaded' }
  }
}
