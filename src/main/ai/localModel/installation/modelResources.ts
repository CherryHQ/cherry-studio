import fs from 'node:fs'

import { loggerService } from '@logger'
import type { LocalModelStatusSnapshot } from '@shared/data/presets/localModel'

import { currentPlatformKey, getSharedArtifact } from '../acquisition/runtimeArtifacts'
import {
  checkGgufFileCompatibility,
  checkKnownGgufWeightCompatibility,
  isRuntimeVersionAtLeast
} from '../engines/llamaServer/ggufCompatibility'
import { requiredArtifacts } from '../runtime/modelRuntime'
import { localModelStorageService } from './LocalModelStorageService'
import type { ChatBundle, ModelBundle } from './modelBundles'
import { runtimeArtifactManager, type RuntimeInstallPlan } from './RuntimeArtifactManager'

export type BundleCompatibility =
  | { supported: true }
  | { supported: false; reason: 'unsupported_platform' }
  | { supported: false; reason: 'incompatible_runtime'; detail?: string }

export function getBundleCompatibility(bundle: ModelBundle): BundleCompatibility {
  const platformSupported =
    bundle.task === 'llm' && 'runtime' in bundle.release
      ? bundle.release.runtime.target === currentPlatformKey()
      : requiredArtifacts(bundle.runtime).every((id) => runtimeArtifactManager.isSupported(id))
  if (!platformSupported) return { supported: false, reason: 'unsupported_platform' }

  if (bundle.task === 'llm' && bundle.release.format === 'gguf' && !('runtime' in bundle.release)) {
    const runtimeVersion = getSharedArtifact('llama-server').version
    if (
      bundle.release.minRuntimeVersion &&
      !isRuntimeVersionAtLeast(runtimeVersion, bundle.release.minRuntimeVersion)
    ) {
      return {
        supported: false,
        reason: 'incompatible_runtime',
        detail: `llama-server >= ${bundle.release.minRuntimeVersion}`
      }
    }
    const weightsFile = bundle.files.find((file) => file.key === 'weights')
    if (weightsFile) {
      const knownCheck = checkKnownGgufWeightCompatibility(weightsFile.sha256, runtimeVersion)
      if (!knownCheck.compatible) {
        return { supported: false, reason: 'incompatible_runtime', detail: knownCheck.detail }
      }
      let weightsPath: string | undefined
      try {
        weightsPath = localModelStorageService.bundleFilePath(bundle, weightsFile)
      } catch {
        weightsPath = undefined
      }
      if (weightsPath) {
        const hasTarget = Boolean(fs.statSync(weightsPath, { throwIfNoEntry: false })?.isFile())
        const check = hasTarget
          ? checkGgufFileCompatibility(weightsPath, runtimeVersion)
          : checkGgufFileCompatibility(`${weightsPath}.part`, runtimeVersion, { cache: false })
        if (!check.compatible) {
          return { supported: false, reason: 'incompatible_runtime', detail: check.detail }
        }
      }
    }
  }

  return { supported: true }
}

export function isBundleSupported(bundle: ModelBundle) {
  return getBundleCompatibility(bundle).supported
}

export function runtimeReady(bundle: ModelBundle) {
  return requiredArtifacts(bundle.runtime).every((id) => runtimeArtifactManager.isReady(id))
}

/** A missing video decoder only blocks requests that actually contain video. */
export function resolveChatDependencies(bundle: ChatBundle, needsVideo: boolean) {
  const compatibility = getBundleCompatibility(bundle)
  if (!compatibility.supported) {
    return {
      status: 'incompatible',
      reason: compatibility.reason,
      ...(compatibility.reason === 'incompatible_runtime' && compatibility.detail && { detail: compatibility.detail })
    } as const
  }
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
  const compatibility = getBundleCompatibility(bundle)
  if (!compatibility.supported) {
    return compatibility.reason === 'incompatible_runtime'
      ? { status: 'unsupported', hintCode: 'incompatible_runtime' }
      : { status: 'unsupported' }
  }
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
