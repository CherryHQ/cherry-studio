import { loggerService } from '@logger'
import i18n from '@renderer/i18n/resolver'
import { ipcApi } from '@renderer/ipc'
import { SESSION_NAME_MAX_LENGTH } from '@shared/data/api/schemas/agentSessions'
import { clampSurrogateBoundary } from '@shared/utils/text'

import { AnthropicImporter } from './importers/AnthropicImporter'
import { ChatgptImporter } from './importers/ChatgptImporter'
import type { ConversationImporter, ImportResponse } from './types'

const logger = loggerService.withContext('ImportService')

type ImportProgressCallback = (percent: number) => void

// Every conversation importer the service registers on construction. Add new
// importers here as they are implemented.
const availableImporters = [new ChatgptImporter(), new AnthropicImporter()]

/**
 * Main import service that manages all conversation importers
 */
class ImportService {
  private importers: Map<string, ConversationImporter> = new Map()

  constructor() {
    // Register all available importers
    for (const importer of availableImporters) {
      this.importers.set(importer.name.toLowerCase(), importer)
      logger.info(`Registered importer: ${importer.name}`)
    }
  }

  /**
   * Get all registered importers
   */
  getImporters(): ConversationImporter[] {
    return Array.from(this.importers.values())
  }

  /**
   * Get importer by name
   */
  getImporter(name: string): ConversationImporter | undefined {
    return this.importers.get(name.toLowerCase())
  }

  /**
   * Auto-detect the appropriate importer for the file content
   */
  detectImporter(fileContent: string): ConversationImporter | null {
    for (const importer of this.importers.values()) {
      if (importer.validate(fileContent)) {
        logger.info(`Detected importer: ${importer.name}`)
        return importer
      }
    }
    logger.warn('No matching importer found for file content')
    return null
  }

  /**
   * Import conversations from file content
   * Automatically detects the format and uses the appropriate importer
   */
  async importConversations(
    fileContent: string,
    importerName?: string,
    onProgress?: ImportProgressCallback
  ): Promise<ImportResponse> {
    try {
      logger.info('Starting import...')
      onProgress?.(0)

      // Parse JSON first to validate format
      let importer: ConversationImporter | null = null

      if (importerName) {
        // Use specified importer
        const foundImporter = this.getImporter(importerName)
        if (!foundImporter) {
          return {
            success: false,
            topicsCount: 0,
            messagesCount: 0,
            error: `Importer "${importerName}" not found`
          }
        }
        importer = foundImporter
      } else {
        // Auto-detect importer
        importer = this.detectImporter(fileContent)
        if (!importer) {
          return {
            success: false,
            topicsCount: 0,
            messagesCount: 0,
            error: i18n.t('import.error.unsupported_format', { defaultValue: 'Unsupported file format' })
          }
        }
      }

      // Validate format
      if (!importer.validate(fileContent)) {
        return {
          success: false,
          topicsCount: 0,
          messagesCount: 0,
          error: i18n.t('import.error.invalid_format', {
            name: importer.name,
            defaultValue: `Invalid ${importer.name} format`
          })
        }
      }
      onProgress?.(5)

      // Parse before creating anything: a failed import must be side-effect free.
      const result = await importer.parse(fileContent)
      onProgress?.(10)

      const importerKey = `import.${importer.name.toLowerCase()}.assistant_name`
      const agentName = i18n.t(importerKey, { defaultValue: `${importer.name} Import` })
      onProgress?.(20)

      const conversations = result.conversations.map((conversation) => ({
        ...conversation,
        name: conversation.name.slice(0, clampSurrogateBoundary(conversation.name, SESSION_NAME_MAX_LENGTH))
      }))

      const imported = await ipcApi.request('ai.agent.import_conversations', {
        agent: { name: agentName, emoji: importer.emoji },
        conversations
      })
      onProgress?.(100)

      logger.info(
        `Import completed: ${imported.sessionIds.length} conversations, ${imported.messagesCount} messages imported`
      )

      return {
        success: true,
        agent: imported.agent,
        topicsCount: imported.sessionIds.length,
        messagesCount: imported.messagesCount
      }
    } catch (error) {
      logger.error('Import failed:', error as Error)
      return {
        success: false,
        topicsCount: 0,
        messagesCount: 0,
        error:
          error instanceof Error ? error.message : i18n.t('import.error.unknown', { defaultValue: 'Unknown error' })
      }
    }
  }

  /**
   * Import ChatGPT conversations (backward compatibility)
   * @deprecated Use importConversations() instead
   */
  async importChatGPTConversations(fileContent: string): Promise<ImportResponse> {
    return this.importConversations(fileContent, 'chatgpt')
  }
}

// Export singleton instance
export const importService = new ImportService()

// Export for backward compatibility
export const importChatGPTConversations = (fileContent: string) => importService.importChatGPTConversations(fileContent)
