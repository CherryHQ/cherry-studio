const HOST_BRIDGE_PREFIX = '__cherry_host__:'

const MAIN_DOMAINS = [
  {
    name: 'file-processing',
    unitName: 'main-domain-file-processing',
    dir: 'src/main/features/fileProcessing',
    entry: 'src/main/features/fileProcessing/index.ts',
    specifier: '@main/features/fileProcessing',
    fileName: 'file-processing.cjs',
    requiresAgentRuntimes: false,
    exports: ['FileProcessingService', 'TesseractRuntimeService'],
    inputPaths: ['src/main/features/fileProcessing', 'src/shared'],
    excludePaths: []
  },
  {
    name: 'knowledge',
    unitName: 'main-domain-knowledge',
    dir: 'src/main/features/knowledge',
    entry: 'src/main/features/knowledge/index.ts',
    specifier: '@main/features/knowledge',
    fileName: 'knowledge.cjs',
    requiresAgentRuntimes: true,
    exports: [
      'KnowledgeService',
      'KnowledgeVectorStoreService',
      'toMaterialRelativePath',
      'assertSafeKnowledgeRelativePath',
      'CHERRY_META_DIR',
      'collectKnowledgeReservedRelativePaths',
      'needsProcessedArtifactReservation',
      'reserveImportedFileRelativePath',
      'DOCUMENT_SEPARATOR',
      'buildNoteSnapshotFile',
      'buildUrlSnapshotFile',
      'createKnowledgeIndexStoreAtPath',
      'hashEmbeddingText'
    ],
    inputPaths: [
      'src/main/features/knowledge',
      'src/shared',
      'packages/aiCore',
      'packages/ai-sdk-provider',
      'packages/provider-registry',
      'packages/web-search',
      'packages/agent-behavior',
      'packages/agent-runtime*'
    ],
    excludePaths: []
  },
  {
    name: 'browser',
    unitName: 'main-domain-browser',
    dir: 'src/main/features/browser',
    entry: 'src/main/features/browser/index.ts',
    specifier: '@main/features/browser',
    fileName: 'browser.cjs',
    requiresAgentRuntimes: false,
    exports: [
      'BrowserSessionService',
      'BrowserSessionError',
      'GuestSession',
      'ANNOTATION_EXPORT_LIMITS',
      'createAccessibilityContext',
      'BrowserControlSession'
    ],
    inputPaths: ['src/main/features/browser', 'src/shared'],
    excludePaths: []
  },
  {
    name: 'local-model',
    unitName: 'main-domain-local-model',
    dir: 'src/main/ai/localModel',
    entry: 'src/main/ai/localModel/index.ts',
    specifier: '@main/ai/localModel',
    fileName: 'local-model.cjs',
    requiresAgentRuntimes: false,
    exports: [
      'AsrInferenceService',
      'EmbeddingInferenceService',
      'LOCAL_EMBEDDING_MAX_INPUT_TOKENS',
      'LOCAL_EMBEDDING_MAX_OVERLAP_TOKENS',
      'OcrInferenceService',
      'TtsInferenceService',
      'LocalModelService'
    ],
    inputPaths: ['src/main/ai/localModel', 'src/shared'],
    excludePaths: ['src/main/ai/localModel/runtime/utilityEntries']
  }
]

const HOST_BRIDGE_SPECS = [
  '@application',
  '@data/dataApiDataChange',
  '@data/services/AgentService',
  '@data/services/AgentSessionService',
  '@data/services/AssistantService',
  '@data/services/BrowserHistoryService',
  '@data/services/KnowledgeBaseService',
  '@data/services/KnowledgeItemService',
  '@data/services/TopicService',
  '@logger',
  '@main/ai/localModel',
  '@main/ai/mcp/browserToolDefinitions',
  '@main/ai/mcp/servers/filesystem',
  '@main/ai/observability',
  '@main/core/lifecycle',
  '@main/core/platform',
  '@main/core/utilityProcess/UtilityProcessError',
  '@main/core/utilityProcess/defineUtilityProcess',
  '@main/core/utilityProcess/runtime/serveUtilityProcess',
  '@main/core/window/titleBarOverlay',
  '@main/core/window/types',
  '@main/i18n',
  '@main/services/RegionService',
  '@main/services/file',
  '@main/services/proxy/pinnedDispatcher',
  '@main/services/webSearch',
  '@main/utils/asar',
  '@main/utils/file',
  '@main/utils/htmlToMarkdown',
  '@main/utils/image',
  '@main/utils/knowledge',
  '@main/utils/legacyDoc',
  '@main/utils/legacyFile',
  '@main/utils/legacyXls',
  '@main/utils/pdf',
  '@main/utils/pdfText',
  '@main/utils/remoteUrlSafety',
  '@main/utils/textEncoding',
  '@main/utils/trigramFtsQuery'
]

const FORBIDDEN_DOMAIN_MODULE_PREFIXES = [
  'src/main/core/application/',
  'src/main/core/logger/',
  'src/main/core/lifecycle/',
  'src/main/i18n/',
  'src/main/data/'
]

function assertDomainGraphAcyclic(adjacencyMap) {
  const state = new Map()
  const stack = []

  function visit(node) {
    const current = state.get(node)
    if (current === 1) {
      const cycleStart = stack.indexOf(node)
      const cycle = [...stack.slice(cycleStart), node].join(' -> ')
      throw new Error(`Circular dependency detected across main domains: ${cycle}`)
    }
    if (current === 2) return

    state.set(node, 1)
    stack.push(node)
    const neighbors = adjacencyMap.get(node) ?? []
    for (const neighbor of neighbors) {
      visit(neighbor)
    }
    stack.pop()
    state.set(node, 2)
  }

  for (const node of adjacencyMap.keys()) {
    if (!state.has(node)) visit(node)
  }
}

module.exports = {
  HOST_BRIDGE_PREFIX,
  MAIN_DOMAINS,
  HOST_BRIDGE_SPECS,
  FORBIDDEN_DOMAIN_MODULE_PREFIXES,
  assertDomainGraphAcyclic
}
