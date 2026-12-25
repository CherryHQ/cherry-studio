/**
 * Download sources for model weights. HuggingFace and hf-mirror expose the compatible
 * `/<repo>/resolve/<revision>/<file>` route; ModelScope nests repos under `models/` and
 * defaults its branch to `master` (HF uses `main`).
 *
 * Download-time only. Inference never consults it: models load by absolute path, which is
 * what keeps them off the network entirely.
 */
import { application } from '@application'
import type { DownloadUrls, ModelSourceId } from '@cherrystudio/provider-registry'
import type { LocalModelDownloadSource } from '@shared/data/preference/preferenceTypes'
import { BINARY_INSTALL_PREFERENCE_KEY } from '@shared/data/presets/binaryTools'

export type { ModelSourceId } from '@cherrystudio/provider-registry'
export type DownloadSourcePreference = 'china-first' | 'global-first'

export function orderDownloadUrls(urls: DownloadUrls, preference: DownloadSourcePreference): string[] {
  if (!('china' in urls)) return [...urls]
  return preference === 'china-first' ? [urls.china, urls.global] : [urls.global, urls.china]
}

interface ModelSource {
  /** e.g. `https://huggingface.co`. */
  remoteHost: string
  /** e.g. `{model}/resolve/{revision}`. */
  remotePathTemplate: string
  /** Branch/tag — `main` on HuggingFace, `master` on ModelScope. */
  revision: string
}

const SOURCES: Record<ModelSourceId, ModelSource> = {
  huggingface: {
    remoteHost: 'https://huggingface.co',
    remotePathTemplate: '{model}/resolve/{revision}',
    revision: 'main'
  },
  'hf-mirror': {
    remoteHost: 'https://hf-mirror.com',
    remotePathTemplate: '{model}/resolve/{revision}',
    revision: 'main'
  },
  modelscope: {
    remoteHost: 'https://www.modelscope.cn',
    remotePathTemplate: 'models/{model}/resolve/{revision}',
    revision: 'master'
  }
}

/**
 * China-first defaults to ModelScope (HuggingFace is hard to reach in China). The preference
 * is resolved once at the management boundary from the egress region, not from display locale.
 */
export function defaultModelSourceId(preference: DownloadSourcePreference): ModelSourceId {
  return preference === 'china-first' ? 'modelscope' : 'huggingface'
}

/** Read user-configured local model download source preference, defaulting to automatic region selection. */
export function readLocalModelDownloadSource(): LocalModelDownloadSource {
  try {
    const value = application.get('PreferenceService')?.get?.('feature.local_model.download_source')
    if (value === 'huggingface' || value === 'hf-mirror' || value === 'modelscope') return value
  } catch {
    // Fall back to automatic region selection when PreferenceService is unavailable.
  }
  return 'auto'
}

/** Region-preferred order across every declared catalog source, with optional user source override. */
export function modelSourceOrder(
  preference: DownloadSourcePreference,
  source: LocalModelDownloadSource = 'auto'
): [ModelSourceId, ...ModelSourceId[]] {
  if (source === 'hf-mirror') return ['hf-mirror', 'modelscope', 'huggingface']
  if (source === 'huggingface') return ['huggingface', 'hf-mirror', 'modelscope']
  if (source === 'modelscope') return ['modelscope', 'hf-mirror', 'huggingface']
  return defaultModelSourceId(preference) === 'modelscope'
    ? ['modelscope', 'hf-mirror', 'huggingface']
    : ['huggingface', 'hf-mirror', 'modelscope']
}

/** Hostname for a catalog model source (e.g. `www.modelscope.cn`). */
export function modelSourceHost(id: ModelSourceId): string {
  return new URL(SOURCES[id].remoteHost).host
}

/**
 * Direct download URL for `<repo>/<file>` on a given mirror, e.g.
 * `https://huggingface.co/PaddlePaddle/PP-OCRv6_medium_det_onnx/resolve/main/inference.onnx`.
 */
export function resolveModelFileUrl(id: ModelSourceId, repo: string, file: string, revision?: string): string {
  const source = SOURCES[id]
  const repoPath = source.remotePathTemplate.replace('{model}', repo).replace('{revision}', revision ?? source.revision)
  return `${source.remoteHost}/${repoPath}/${file}`
}

const CHINA_TIMEZONES = new Set([
  'Asia/Shanghai',
  'Asia/Chongqing',
  'Asia/Harbin',
  'Asia/Urumqi',
  'Asia/Kashgar',
  'PRC'
])

function sanitizePublicMirrorUrl(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  if (!trimmed) return undefined
  try {
    const parsed = new URL(trimmed)
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) {
      return undefined
    }
    return parsed.toString().replace(/\/$/, '')
  } catch {
    return undefined
  }
}

/** Read user-configured binary install mirrors cleanly, ignoring missing services or invalid URLs. */
export function readInstallMirrorSettings(): { githubMirror?: string; npmRegistry?: string } {
  try {
    const settings = application.get('PreferenceService')?.get?.(BINARY_INSTALL_PREFERENCE_KEY) as
      | { githubMirror?: string; npmRegistry?: string }
      | undefined
    return {
      githubMirror: sanitizePublicMirrorUrl(settings?.githubMirror),
      npmRegistry: sanitizePublicMirrorUrl(settings?.npmRegistry)
    }
  } catch {
    return {}
  }
}

/** Prepend `githubMirror/<url>` ahead of direct `github.com` URLs while preserving direct fallback. */
export function applyGithubMirror(urls: readonly string[], githubMirror?: string): string[] {
  if (!githubMirror) return [...urls]
  const out: string[] = []
  const seen = new Set<string>()
  const push = (url: string) => {
    if (seen.has(url)) return
    seen.add(url)
    out.push(url)
  }
  for (const url of urls) {
    if (url.startsWith('https://github.com/')) {
      push(`${githubMirror}/${url}`)
    }
    push(url)
  }
  return out
}

export interface RegionDetector {
  detectIsInChina?: () => Promise<boolean>
  isInChina: () => Promise<boolean>
}

/** Resolve download region preference, falling back to local timezone when IP geolocation is blocked. */
export async function resolveDownloadSourcePreference(
  region?: RegionDetector,
  timeZone?: string
): Promise<DownloadSourcePreference> {
  const target = region ?? (await import('@main/services/RegionService')).regionService
  if (typeof target.detectIsInChina === 'function') {
    try {
      return (await target.detectIsInChina()) ? 'china-first' : 'global-first'
    } catch {
      const tz = timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
      return CHINA_TIMEZONES.has(tz) ? 'china-first' : 'global-first'
    }
  }
  return (await target.isInChina()) ? 'china-first' : 'global-first'
}
