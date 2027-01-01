export const AsrEngine = { Sherpa: 'sherpa', SherpaStreaming: 'sherpa-streaming', Mlx: 'mlx' } as const
export type AsrEngine = (typeof AsrEngine)[keyof typeof AsrEngine]

export interface FunAsrModelPaths {
  encoder: string
  llm: string
  embedding: string
  tokenizerDir: string
  voiceActivityDetector: string
}

export interface StreamingAsrModelPaths {
  encoder: string
  decoder: string
  joiner: string
  tokens: string
  voiceActivityDetector: string
}

export type AsrTranscribeSource =
  | { kind: 'wav'; filePath: string }
  | { kind: 'samples'; samples: Float32Array; sampleRate: number }

export type AsrModelConfig =
  | { engine: typeof AsrEngine.Sherpa; modelPaths: FunAsrModelPaths }
  | { engine: typeof AsrEngine.SherpaStreaming; modelPaths: StreamingAsrModelPaths }
  | { engine: typeof AsrEngine.Mlx; modelDir: string }

export type AsrTranscribePayload =
  | { engine: typeof AsrEngine.Sherpa; modelPaths: FunAsrModelPaths; source: AsrTranscribeSource }
  | { engine: typeof AsrEngine.Mlx; modelDir: string; source: Extract<AsrTranscribeSource, { kind: 'samples' }> }

export interface AsrSegment {
  text: string
  start: number
  end: number
}

export interface RecognizedWord {
  /** Includes the space before the word where the language needs one. */
  text: string
  /** Seconds since the beginning of the stream. Runs 0.2 to 0.3 seconds late. */
  start: number
}

/** How speech is found in the sound. What suits a voice near the microphone may miss one across the room. */
export interface SpeechDetection {
  /** From 0.01 to below 1. A lower value notices quieter speech and fewer pauses. */
  threshold?: number
  /** Audio kept from before speech was noticed, so that the first syllable is not cut off. */
  lookbackSeconds?: number
}

/** One stretch of speech between two pauses. */
export interface RecognitionSegment {
  /** Counts from 0 within the stream. */
  index: number
  /** Counts from 1 within the segment. */
  revision: number
  /** The words joined together. */
  text: string
  /** Words before the last one no longer change. The last one may grow until `final`. */
  words: RecognizedWord[]
  /** Seconds of the stream this version covers. */
  start: number
  end: number
  final: boolean
}

export type RecognitionUpdate =
  | { type: 'segment'; segment: RecognitionSegment }
  /** The recogniser has listened up to `at`, in seconds of the stream, and has nothing new to write. */
  | { type: 'progress'; at: number; speaking: boolean }
  /** Answers one `settle()`. Everything before it has been reported. */
  | { type: 'settled' }
