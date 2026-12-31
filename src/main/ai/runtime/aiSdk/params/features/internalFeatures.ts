/**
 * Internal request features — one bundle per concern. Order matters because
 * AI SDK plugin order is significant.
 *
 * Portable wire/protocol features live in `@cherrystudio/model-runtime/runtime`
 * (`wireFeatures.ts`); this file interleaves them with Desktop-only host features
 * (devtools, contextBuild, privacyRedaction, cherryInImageCompression,
 * toolSchemaCompatibility notifications, openaiVideo, steerYield, inLoopCompaction).
 */

import {
  createPortablePostRedactionWireFeatures,
  createPortablePreContextWireFeatures
} from '@cherrystudio/model-runtime/runtime'
import { loggerService } from '@logger'
import { runWithResponsesStoreObserver } from '@main/ai/utils/responsesSseNormalizer'
import { VOLATILE_PROMPT_VARIABLES } from '@shared/ai/promptVariables'

import type { RequestFeature } from '../feature'
import type { RequestScope } from '../scope'
import { cherryInImageCompressionFeature } from './cherryInImageCompression'
import { contextBuildFeature } from './contextBuild'
import { devtoolsFeature } from './devtools'
import { inLoopCompactionFeature } from './inLoopCompaction'
import { openaiVideoFeature } from './openaiVideo'
import { privacyRedactionFeature } from './privacyRedaction'
import { simulateStreamingFeature } from './simulateStreaming'
import { steerYieldFeature } from './steerYield'
import { terminalToolFailureFeature } from './terminalToolFailure'
import { toolSchemaCompatibilityFeature } from './toolSchemaCompatibility'

const portablePreContext = createPortablePreContextWireFeatures<RequestScope>({
  dsmlLogger: loggerService.withContext('deepseekDsmlParser'),
  runWithResponsesStoreObserver
})

const portablePostRedaction = createPortablePostRedactionWireFeatures<RequestScope>({
  noThinkLogger: loggerService.withContext('noThinkPlugin'),
  volatilePromptVariables: VOLATILE_PROMPT_VARIABLES
})

export const INTERNAL_FEATURES: readonly RequestFeature[] = [
  devtoolsFeature,
  ...portablePreContext,
  simulateStreamingFeature,
  // Must precede anthropic-cache: middleware array order = transformParams
  // order, and truncation has to rewrite tool results BEFORE cache markers
  // are placed on trailing messages (part-level providerOptions survive
  // the context middleware's IR round-trip — pinned by contextBuild.test.ts).
  contextBuildFeature,
  // Redact readable prompt content before cache markers or text flattening run.
  privacyRedactionFeature,
  cherryInImageCompressionFeature,
  ...portablePostRedaction.beforeToolSchema,
  // Provider compatibility: strip unsupported schema keywords, then apply Gemini-specific tool filtering.
  toolSchemaCompatibilityFeature,
  ...portablePostRedaction.afterToolSchema,
  openaiVideoFeature,
  ...portablePostRedaction.afterVideo,
  // Stop when a trusted local tool cannot succeed without an external change.
  terminalToolFailureFeature,
  // Stop condition only (no plugins/hooks) — yields a chat turn when a steer is queued.
  steerYieldFeature,
  // Hook only — `prepareStep` rewrites the in-flight prompt with a compacted
  // history when it crosses 80% of the context window (keeps each call under budget).
  inLoopCompactionFeature
]
