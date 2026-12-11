import type { VoiceCapabilityKind } from '../contracts/vendors'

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
