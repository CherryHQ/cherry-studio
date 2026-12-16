import type { ModelCapability, Modality } from '@shared/data/types/model'

export const MODEL_CAPABILITY_LABELS: Record<ModelCapability, string> = {
  'function-call': 'models.type.function_calling',
  reasoning: 'models.type.reasoning',
  'image-recognition': 'models.type.vision',
  'image-generation': 'settings.models.add.capabilities.image_generation',
  'audio-recognition': 'settings.models.summary.audio_recognition',
  'audio-generation': 'models.type.speech',
  embedding: 'models.type.embedding',
  rerank: 'models.type.rerank',
  'audio-transcript': 'models.type.transcription',
  'video-recognition': 'settings.models.summary.video_recognition',
  'video-generation': 'settings.models.summary.video_generation',
  'structured-output': 'settings.models.summary.structured_output',
  'file-input': 'settings.models.summary.file_input',
  'code-execution': 'chat.settings.code_execution.title',
  'file-search': 'settings.models.summary.file_search',
  'computer-use': 'settings.computerUse.title'
}
export const MODEL_MODALITY_LABELS: Record<Modality, string> = {
  text: 'models.type.text',
  image: 'models.type.image',
  audio: 'models.type.audio',
  video: 'models.type.video',
  vector: 'settings.models.summary.vector'
}
