import type { LocalInferenceProfileId, LocalInferenceRuntimeProfile } from './protocol'

/** What a platform offers every model. WebGPU is for single models that ask for it. */
type PlatformProfile = LocalInferenceRuntimeProfile & { id: Exclude<LocalInferenceProfileId, 'webgpu'> }

const COREML_FLAG_ONLY_ALLOW_STATIC_INPUT_SHAPES = 8

export interface LocalInferenceTarget {
  platform: NodeJS.Platform
  arch: string
}

export const CPU_LOCAL_INFERENCE_PROFILE: PlatformProfile = {
  id: 'cpu',
  transformersDevice: 'cpu',
  sessionOptions: { executionProviders: ['cpu'] }
}

const DIRECTML_PROFILE: PlatformProfile = {
  id: 'directml',
  transformersDevice: 'dml',
  sessionOptions: {
    executionProviders: ['dml', 'cpu'],
    enableMemPattern: false,
    executionMode: 'sequential'
  }
}

const COREML_PROFILE: PlatformProfile = {
  id: 'coreml',
  transformersDevice: 'coreml',
  sessionOptions: { executionProviders: ['coreml', 'cpu'] },
  embeddingSessionOptions: {
    // Restrict CoreML to static-shape subgraphs; PaddleOCR must allow dynamic image inputs.
    executionProviders: [{ name: 'coreml', coreMlFlags: COREML_FLAG_ONLY_ALLOW_STATIC_INPUT_SHAPES }, 'cpu']
  }
}

/** For a model with separate weight files, which CoreML cannot load. */
const WEBGPU_PROFILE: LocalInferenceRuntimeProfile = {
  id: 'webgpu',
  transformersDevice: 'webgpu',
  sessionOptions: { executionProviders: ['webgpu', 'cpu'] }
}

const HARDWARE_PROFILES: Partial<Record<NodeJS.Platform, Record<string, PlatformProfile>>> = {
  win32: { x64: DIRECTML_PROFILE, arm64: DIRECTML_PROFILE },
  darwin: { arm64: COREML_PROFILE }
}

const currentTarget = (): LocalInferenceTarget => ({ platform: process.platform, arch: process.arch })

export function resolveLocalInferenceProfile(
  hardwareAccelerationEnabled: boolean,
  target = currentTarget()
): PlatformProfile {
  return hardwareAccelerationEnabled
    ? (HARDWARE_PROFILES[target.platform]?.[target.arch] ?? CPU_LOCAL_INFERENCE_PROFILE)
    : CPU_LOCAL_INFERENCE_PROFILE
}

/** WebGPU where it was measured. Elsewhere the processor does the work. */
export const resolveWebGpuProfile = (
  hardwareAccelerationEnabled: boolean,
  { platform, arch } = currentTarget()
): LocalInferenceRuntimeProfile =>
  hardwareAccelerationEnabled && platform === 'darwin' && arch === 'arm64'
    ? WEBGPU_PROFILE
    : CPU_LOCAL_INFERENCE_PROFILE
