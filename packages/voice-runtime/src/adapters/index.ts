export { normalizeBaseUrl as normalizeVoiceBaseUrl } from '../internal/http'
export { createGeminiLiveSession, type GeminiLiveSessionOptions } from './realtime/geminiLive'
export {
  createOpenAiRealtimeProtocolDriver,
  createOpenAiRealtimeSession,
  createOpenAiRealtimeSessionConfig,
  createOpenAiWebRtcOfferExchange,
  type OpenAiRealtimeProtocolDriver,
  type OpenAiRealtimeSessionOptions
} from './realtime/openaiRealtime'
export {
  createVolcengineRealtimeSession,
  VolcRealtimeEvent,
  type VolcengineRealtimeSessionOptions
} from './realtime/volcengineRealtime'
export { createOpenAiSttBatchAdapter } from './stt/openaiStt'
export { createElevenLabsTtsAdapter } from './tts/elevenlabsTts'
export { createMiniMaxTtsAdapter } from './tts/minimaxTts'
export { createOpenAiTtsAdapter } from './tts/openaiTts'
export { createVolcengineTtsAdapter } from './tts/volcengineTts'
