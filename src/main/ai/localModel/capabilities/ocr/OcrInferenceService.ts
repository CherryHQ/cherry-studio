import { Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import type { LocalOcrModelBundleId } from '@shared/data/presets/localModel'

import { type OcrInferenceContract, ocrInferenceProcess } from '../../runtime/inferenceProcess'
import { InferenceServiceBase } from '../../runtime/InferenceServiceBase'
import { resolveOcrModelPaths, resolveSelectedOcrModelId } from './modelPaths'
import type { OcrLine, OcrRecognizeSource } from './protocol'

/** Local OCR inference (PaddleOCR via ppu-paddle-ocr) in its own utility process. */
@Injectable('OcrInferenceService')
@ServicePhase(Phase.WhenReady)
export class OcrInferenceService extends InferenceServiceBase<OcrInferenceContract> {
  constructor() {
    super(ocrInferenceProcess, 'ocr')
  }

  /**
   * OCR an image off the main thread; loads the PaddleOCR model first if not cached.
   *
   * @returns the joined text plus the per-run boxes in the image's pixel space
   *   (empty when the engine reported none, so callers never branch on null).
   */
  async recognize(
    source: OcrRecognizeSource,
    signal?: AbortSignal,
    modelId: LocalOcrModelBundleId = resolveSelectedOcrModelId()
  ): Promise<{ text: string; lines: OcrLine[][] }> {
    return this.run(modelId, 'recognize', () => ({ modelPaths: resolveOcrModelPaths(modelId), source }), { signal })
  }
}
