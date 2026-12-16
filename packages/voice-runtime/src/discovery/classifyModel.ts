import { getVoiceVendor } from '../catalog/vendors'
import type { VoiceCapabilityKind, VoiceVendorId } from '../contracts/vendors'

const OPENAI_REALTIME_CHAT = /(?:^|[/:])gpt-(?:4o-(?:mini-)?)?realtime(?:-(?:mini|preview|\d+(?:\.\d+)*))*$/i
const OPENAI_LIVE_TRANSCRIBE = /(?:^|[-_/:])live-transcribe(?:$|[-_/.])/i
const GEMINI_NON_CONVERSATIONAL_LIVE = /(?:^|[-_/:])(?:transcribe|translate|tts|music)(?:$|[-_/.])/i

export function isUnsupportedRealtimeModel(modelId: string): boolean {
  const id = modelId.trim()
  if (/(?:^|[/:])gemini-(?:live-2\.5-flash-preview|2\.0-flash-live-001)$/i.test(id)) return true
  if (/(?:^|[/:])gemini-(?:.*-)?(?:transcribe-live|live-translate)(?:$|[-_/.])/i.test(id)) return true
  if (OPENAI_LIVE_TRANSCRIBE.test(id)) return true
  return /(?:^|[/:])gpt-(?:4o-(?:mini-)?)?realtime(?:$|[-_/.])/i.test(id) && !OPENAI_REALTIME_CHAT.test(id)
}

export function classifyOpenAiVoiceModel(modelId: string): VoiceCapabilityKind[] {
  const id = modelId.trim().toLowerCase()
  if (!id) return []

  if (OPENAI_REALTIME_CHAT.test(id)) return ['realtime-s2s']
  if (/(?:^|[-_/:])realtime(?:$|[-_/.])/.test(id)) return []
  if (OPENAI_LIVE_TRANSCRIBE.test(id)) return []

  const capabilities = new Set<VoiceCapabilityKind>()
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
  if (isUnsupportedRealtimeModel(id) || GEMINI_NON_CONVERSATIONAL_LIVE.test(id)) return []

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
