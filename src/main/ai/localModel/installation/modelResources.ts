import { loggerService } from '@logger'
import type { LocalModelStatusSnapshot } from '@shared/data/presets/localModel'

import { currentPlatformKey } from '../acquisition/runtimeArtifacts'
import { requiredArtifacts } from '../runtime/modelRuntime'
import { localModelStorageService } from './LocalModelStorageService'
import type { ChatBundle, ModelBundle } from './modelBundles'
import { runtimeArtifactManager, type RuntimeInstallPlan } from './RuntimeArtifactManager'

export function isBundleSupported(bundle: ModelBundle) {
  if (bundle.task === 'llm' && 'runtime' in bundle.release)
    return bundle.release.runtime.target === currentPlatformKey()
  return requiredArtifacts(bundle.runtime).every((id) => runtimeArtifactManager.isSupported(id))
}

export function runtimeReady(bundle: ModelBundle) {
  return requiredArtifacts(bundle.runtime).every((id) => runtimeArtifactManager.isReady(id))
}

/** A missing video decoder only blocks requests that actually contain video. */
export function resolveChatDependencies(bundle: ChatBundle, needsVideo: boolean) {
  if (!isBundleSupported(bundle)) return { status: 'incompatible' } as const
  if (!localModelStorageService.isCommitted(bundle)) return { status: 'uncommitted' } as const
  const missing = requiredArtifacts(bundle.runtime, needsVideo).filter((id) => !runtimeArtifactManager.isReady(id))
  if (missing.length) return { status: 'missing_runtime', missing } as const
  const dir = localModelStorageService.resolveInstalledDir(bundle)
  if (dir) return { status: 'ready', dir } as const
  const files = localModelStorageService.pendingBundleFiles(bundle)
  return { status: 'missing_files', missing: files.map((file) => file.relPath) } as const
}

export function chatRuntimeDir(bundle: ChatBundle, needsVideo: boolean) {
  const result = resolveChatDependencies(bundle, needsVideo)
  return result.status === 'ready' ? result.dir : null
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
  const remaining = (key: 'projector' | 'runtime') =>
    localModelStorageService.remainingWeightBytes(
      bundle,
      pending.filter((file) => file.key === key)
    ) ?? 0
  const projector = remaining('projector')
  const engine = remaining('runtime')
  return {
    weights,
    archives: runtime.archives,
    extracted: runtime.extracted,
    downloadPlan: {
      ...runtime.breakdown,
      runtime: runtime.breakdown.runtime + engine,
      projector,
      weights: weights - projector - engine
    }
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
