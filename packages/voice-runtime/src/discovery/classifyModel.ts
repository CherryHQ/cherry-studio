import { getVoiceVendor } from '../catalog/vendors'
import type { VoiceCapabilityKind, VoiceVendorId } from '../contracts/vendors'

export function classifyOpenAiVoiceModel(modelId: string): VoiceCapabilityKind[] {
  const id = modelId.trim().toLowerCase()
  if (!id) return []

  const capabilities = new Set<VoiceCapabilityKind>()
  if (/realtime/.test(id)) {
    capabilities.add('realtime-s2s')
  }
  if (/transcribe/.test(id)) {
    capabilities.add('stt-batch')
  }
  if (/(?:^|[-_/])(whisper|sensevoice|paraformer|funasr|asr)(?:$|[-_/.])/.test(id) || /whisper/.test(id)) {
    capabilities.add('stt-batch')
  }
  if (/(?:tts|cosyvoice|kokoro|fish-speech|speech)/.test(id)) {
    capabilities.add('tts-stream')
    capabilities.add('tts-batch')
  }
  return [...capabilities]
}

export function classifyGeminiVoiceModel(
  modelId: string,
  supportedGenerationMethods: readonly string[] = []
): VoiceCapabilityKind[] {
  const id = modelId.trim().toLowerCase()
  if (!id) return []

  const capabilities = new Set<VoiceCapabilityKind>()
  if (supportedGenerationMethods.includes('bidiGenerateContent') || /(?:live|native-audio)/.test(id)) {
    capabilities.add('realtime-s2s')
  }
  return [...capabilities]
}

export function classifyVoiceModel(
  vendorId: VoiceVendorId,
  modelId: string,
  supportedGenerationMethods?: readonly string[]
): readonly VoiceCapabilityKind[] {
  const id = modelId.trim().toLowerCase()
  if (vendorId === 'gemini') return classifyGeminiVoiceModel(id, supportedGenerationMethods)
  const builtin = getVoiceVendor(vendorId).builtinModels.find((model) => model.id === id)
  if (builtin) return builtin.capabilities
  if (vendorId === 'openai' || vendorId === 'openai-compatible') return classifyOpenAiVoiceModel(id)
  return []
}
