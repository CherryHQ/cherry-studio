import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import * as applicationMod from '@application'
import * as dataApiDataChangeMod from '@data/dataApiDataChange'
import * as agentServiceMod from '@data/services/AgentService'
import * as agentSessionServiceMod from '@data/services/AgentSessionService'
import * as assistantServiceMod from '@data/services/AssistantService'
import * as browserHistoryServiceMod from '@data/services/BrowserHistoryService'
import * as knowledgeBaseServiceMod from '@data/services/KnowledgeBaseService'
import * as knowledgeItemServiceMod from '@data/services/KnowledgeItemService'
import * as topicServiceMod from '@data/services/TopicService'
import * as loggerMod from '@logger'
import * as browserToolDefinitionsMod from '@main/ai/mcp/browserToolDefinitions'
import * as mcpFilesystemMod from '@main/ai/mcp/servers/filesystem'
import * as observabilityMod from '@main/ai/observability'
import * as lifecycleMod from '@main/core/lifecycle'
import * as platformMod from '@main/core/platform'
import * as defineUtilityProcessMod from '@main/core/utilityProcess/defineUtilityProcess'
import * as serveUtilityProcessMod from '@main/core/utilityProcess/runtime/serveUtilityProcess'
import * as utilityProcessErrorMod from '@main/core/utilityProcess/UtilityProcessError'
import * as titleBarOverlayMod from '@main/core/window/titleBarOverlay'
import * as windowTypesMod from '@main/core/window/types'
import * as i18nMod from '@main/i18n'
import * as fileServiceMod from '@main/services/file'
import * as pinnedDispatcherMod from '@main/services/proxy/pinnedDispatcher'
import * as regionServiceMod from '@main/services/RegionService'
import * as webSearchMod from '@main/services/webSearch'
import * as asarUtilsMod from '@main/utils/asar'
import * as fileUtilsMod from '@main/utils/file'
import * as htmlToMarkdownUtilsMod from '@main/utils/htmlToMarkdown'
import * as imageUtilsMod from '@main/utils/image'
import * as knowledgeUtilsMod from '@main/utils/knowledge'
import * as legacyDocUtilsMod from '@main/utils/legacyDoc'
import * as legacyFileUtilsMod from '@main/utils/legacyFile'
import * as legacyXlsUtilsMod from '@main/utils/legacyXls'
import * as pdfUtilsMod from '@main/utils/pdf'
import * as pdfTextUtilsMod from '@main/utils/pdfText'
import * as remoteUrlSafetyUtilsMod from '@main/utils/remoteUrlSafety'
import * as textEncodingUtilsMod from '@main/utils/textEncoding'
import * as trigramFtsQueryUtilsMod from '@main/utils/trigramFtsQuery'

const HOST_STATIC_MODULES: Record<string, unknown> = {
  '@application': applicationMod,
  '@data/dataApiDataChange': dataApiDataChangeMod,
  '@data/services/AgentService': agentServiceMod,
  '@data/services/AgentSessionService': agentSessionServiceMod,
  '@data/services/AssistantService': assistantServiceMod,
  '@data/services/BrowserHistoryService': browserHistoryServiceMod,
  '@data/services/KnowledgeBaseService': knowledgeBaseServiceMod,
  '@data/services/KnowledgeItemService': knowledgeItemServiceMod,
  '@data/services/TopicService': topicServiceMod,
  '@logger': loggerMod,
  '@main/ai/mcp/browserToolDefinitions': browserToolDefinitionsMod,
  '@main/ai/mcp/servers/filesystem': mcpFilesystemMod,
  '@main/ai/observability': observabilityMod,
  '@main/core/lifecycle': lifecycleMod,
  '@main/core/platform': platformMod,
  '@main/core/utilityProcess/UtilityProcessError': utilityProcessErrorMod,
  '@main/core/utilityProcess/defineUtilityProcess': defineUtilityProcessMod,
  '@main/core/utilityProcess/runtime/serveUtilityProcess': serveUtilityProcessMod,
  '@main/core/window/titleBarOverlay': titleBarOverlayMod,
  '@main/core/window/types': windowTypesMod,
  '@main/i18n': i18nMod,
  '@main/services/RegionService': regionServiceMod,
  '@main/services/file': fileServiceMod,
  '@main/services/proxy/pinnedDispatcher': pinnedDispatcherMod,
  '@main/services/webSearch': webSearchMod,
  '@main/utils/asar': asarUtilsMod,
  '@main/utils/file': fileUtilsMod,
  '@main/utils/htmlToMarkdown': htmlToMarkdownUtilsMod,
  '@main/utils/image': imageUtilsMod,
  '@main/utils/knowledge': knowledgeUtilsMod,
  '@main/utils/legacyDoc': legacyDocUtilsMod,
  '@main/utils/legacyFile': legacyFileUtilsMod,
  '@main/utils/legacyXls': legacyXlsUtilsMod,
  '@main/utils/pdf': pdfUtilsMod,
  '@main/utils/pdfText': pdfTextUtilsMod,
  '@main/utils/remoteUrlSafety': remoteUrlSafetyUtilsMod,
  '@main/utils/textEncoding': textEncodingUtilsMod,
  '@main/utils/trigramFtsQuery': trigramFtsQueryUtilsMod
}

export const HOST_BRIDGE_REGISTERED_SPECS = [...Object.keys(HOST_STATIC_MODULES), '@main/ai/localModel'].sort((a, b) =>
  a.localeCompare(b)
)

type HostBridgeGlobal = typeof globalThis & {
  __CHERRY_MAIN_HOST_MODULES__?: Record<string, unknown>
}

const cjsRequire = typeof require === 'function' ? require : createRequire(fileURLToPath(import.meta.url))

function resolveMainDomainPath(fileName: string): string {
  let dir = path.dirname(fileURLToPath(import.meta.url))
  for (let i = 0; i < 4; i++) {
    const candidate = path.join(dir, 'main-domains', fileName)
    if (fs.existsSync(candidate)) return candidate
    dir = path.dirname(dir)
  }
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../main-domains', fileName)
}

export function ensureMainDomainHostBridge(): Record<string, unknown> {
  const host = globalThis as HostBridgeGlobal
  if (host.__CHERRY_MAIN_HOST_MODULES__) return host.__CHERRY_MAIN_HOST_MODULES__

  const registry: Record<string, unknown> = { ...HOST_STATIC_MODULES }
  Object.defineProperty(registry, '@main/ai/localModel', {
    enumerable: true,
    configurable: true,
    get: () => cjsRequire(resolveMainDomainPath('local-model.cjs'))
  })
  host.__CHERRY_MAIN_HOST_MODULES__ = registry
  return registry
}

export function loadMainDomainModule(fileName: string): Record<string, unknown> {
  ensureMainDomainHostBridge()
  return cjsRequire(resolveMainDomainPath(fileName)) as Record<string, unknown>
}
