import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory()
})

vi.mock('../../installation/RuntimeArtifactManager', () => ({
  runtimeArtifactManager: { entryPath: (id: string) => `/bindings/${id}.node` }
}))

const { asrInferenceProcess } = await import('../../capabilities/asr/AsrInferenceService')
const { embeddingInferenceProcess, ocrInferenceProcess, redactionInferenceProcess } =
  await import('../inferenceProcess')

const HARDWARE_KEY = 'feature.local_model.hardware_acceleration.enabled'

beforeEach(() => {
  MockMainPreferenceServiceUtils.resetMocks()
  // Pinned off so the resolved profile is `cpu` on every host platform.
  MockMainPreferenceServiceUtils.setPreferenceValue(HARDWARE_KEY, false)
})

describe('inference process definitions', () => {
  it('keeps ASR and redaction warm for ten minutes without extending OCR or embedding lifetimes', () => {
    expect(asrInferenceProcess.idleTimeoutMs).toBe(10 * 60_000)
    expect(redactionInferenceProcess.idleTimeoutMs).toBe(10 * 60_000)
    expect(ocrInferenceProcess.idleTimeoutMs).toBe(60_000)
    expect(embeddingInferenceProcess.idleTimeoutMs).toBe(60_000)
  })

  it('carries the catalog artifact paths and nothing a credential could ride in on', async () => {
    const [embedding, ocr] = await Promise.all([
      embeddingInferenceProcess.createInitData!(),
      ocrInferenceProcess.createInitData!()
    ])

    for (const initData of [embedding, ocr]) {
      // Inference is offline, so the key set is the contract: anything else here (a proxy
      // policy, a token) would be a secret handed to a process that has no use for it.
      expect(Object.keys(initData).sort()).toEqual(['appPath', 'artifactPaths', 'runtimeProfile'])
      // The binding path must arrive before the first require of transformers/ppu.
      expect(initData.artifactPaths['onnxruntime-node']).toBe('/bindings/onnxruntime-node.node')
      expect(initData.runtimeProfile.id).toBe('cpu')
    }
  })

  it('resolves the hardware profile at launch, not at build time', async () => {
    const { resolveLocalInferenceProfile } = await import('../inferenceAcceleration')
    MockMainPreferenceServiceUtils.setPreferenceValue(HARDWARE_KEY, true)

    const initData = await embeddingInferenceProcess.createInitData!()

    expect(initData.runtimeProfile).toEqual(resolveLocalInferenceProfile(true))
  })

  it('uses the task-owned ASR profile policy for process initialization', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue(HARDWARE_KEY, true)

    const initData = await asrInferenceProcess.createInitData!()

    expect(Object.keys(initData).sort()).toEqual(['appPath', 'artifactPaths', 'runtimeProfile'])
    expect(initData.artifactPaths).toEqual({
      'sherpa-onnx': '/bindings/sherpa-onnx.node',
      'mlx-node': '/bindings/mlx-node.node'
    })
    expect(initData.runtimeProfile).toBe(asrInferenceProcess.resolveRuntimeProfile())
    expect(initData.runtimeProfile.id).toBe('cpu')
  })
})
