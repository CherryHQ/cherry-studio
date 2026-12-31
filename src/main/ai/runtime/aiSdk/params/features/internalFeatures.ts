/**
 * Internal request features — one bundle per concern. Order matters because
 * AI SDK plugin order is significant (e.g. `reasoning-extraction` must run
 * before `simulate-streaming`). Mirrors the prior `PluginBuilder.buildPlugins`
 * decision tree, now expressed as `RequestFeature.applies` gates.
 *
 * Attachments (pdf/office/image/audio/video) are routed in `prepareChatMessages`
 * (`messages/attachmentRouting.ts`) — native inline or extracted text, with
 * `tools/adapters/aiSdk/builtin/ReadFileTool.ts` (`read_file`) paging the
 * overflow — so there is no
 * document-conversion middleware here.
 */

import type { RequestFeature } from '../feature'
import { anthropicCacheFeature } from './anthropicCache'
import { anthropicHeadersFeature } from './anthropicHeaders'
import { anthropicThinkingBindingFeature } from './anthropicThinkingBinding'
import { bedrockAnthropicCacheFeature } from './bedrockAnthropicCache'
import { cherryInImageCompressionFeature } from './cherryInImageCompression'
import { contextBuildFeature } from './contextBuild'
import { conversationStateReplayFeature } from './conversationStateReplay'
import { deepseekDsmlParserFeature } from './deepseekDsmlParserPlugin'
import { deepseekResponsesReasoningReplayFeature } from './deepseekResponsesReasoningReplay'
import { deepseekResponsesToolOrderFeature } from './deepseekResponsesToolOrder'
import { devtoolsFeature } from './devtools'
import { flattenTextContentFeature } from './flattenTextContent'
import { gatewayAnthropicCacheFeature, gatewayUsageNormalizeFeature } from './gatewayUsageNormalize'
import { grokReasoningReplayFeature } from './grokReasoningReplay'
import { inLoopCompactionFeature } from './inLoopCompaction'
import { noThinkFeature } from './noThink'
import { openaiVideoFeature } from './openaiVideo'
import { openrouterReasoningFeature } from './openrouterReasoning'
import { privacyRedactionFeature } from './privacyRedaction'
import { providerUrlContextFeature } from './providerUrlContext'
import { providerWebSearchFeature } from './providerWebSearch'
import { qwenAnthropicWebToolsFeature } from './qwenAnthropicWebTools'
import { qwenEnableThinkingFeature } from './qwenEnableThinking'
import { qwenThinkingFeature } from './qwenThinking'
import { reasoningExtractionFeature } from './reasoningExtraction'
import { simulateStreamingFeature } from './simulateStreaming'
import { steerYieldFeature } from './steerYield'
import { stripReasoningReplayFeature } from './stripReasoningReplay'
import { terminalToolFailureFeature } from './terminalToolFailure'
import { toolSchemaCompatibilityFeature } from './toolSchemaCompatibility'

export const INTERNAL_FEATURES: readonly RequestFeature[] = [
  devtoolsFeature,
  gatewayUsageNormalizeFeature,
  // DeepSeek-only: re-extract DSML-markup tool calls from text before reasoning extraction.
  deepseekDsmlParserFeature,
  // DeepSeek-only: tag replayed reasoning so the Responses serializer passes it back (#18150).
  deepseekResponsesReasoningReplayFeature,
  grokReasoningReplayFeature,
  conversationStateReplayFeature,
  reasoningExtractionFeature,
  simulateStreamingFeature,
  // Must precede anthropic-cache: middleware array order = transformParams
  // order, and truncation has to rewrite tool results BEFORE cache markers
  // are placed on trailing messages (part-level providerOptions survive
  // the context middleware's IR round-trip — pinned by contextBuild.test.ts).
  contextBuildFeature,
  // Redact readable prompt content before cache markers or text flattening run.
  privacyRedactionFeature,
  cherryInImageCompressionFeature,
  deepseekResponsesToolOrderFeature,
  anthropicCacheFeature,
  // Bedrock drops the `anthropic` markers above and reads message-level cache points instead.
  bedrockAnthropicCacheFeature,
  // Vercel AI Gateway drops the `anthropic` markers above and caches on its own option instead.
  gatewayAnthropicCacheFeature,
  anthropicHeadersFeature,
  // Chat Completions gateways reject content-part arrays where a string is expected.
  flattenTextContentFeature,
  anthropicThinkingBindingFeature,
  // Provider compatibility: strip unsupported schema keywords, then apply Gemini-specific tool filtering.
  toolSchemaCompatibilityFeature,
  openrouterReasoningFeature,
  noThinkFeature,
  qwenThinkingFeature,
  qwenEnableThinkingFeature,
  // The HuggingFace router rejects reasoning input items — strip them on replay.
  stripReasoningReplayFeature,
  providerWebSearchFeature,
  providerUrlContextFeature,
  openaiVideoFeature,
  qwenAnthropicWebToolsFeature,
  // Stop when a trusted local tool cannot succeed without an external change.
  terminalToolFailureFeature,
  // Stop condition only (no plugins/hooks) — yields a chat turn when a steer is queued.
  steerYieldFeature,
  // Hook only — `prepareStep` rewrites the in-flight prompt with a compacted
  // history when it crosses 80% of the context window (keeps each call under budget).
  inLoopCompactionFeature
]
