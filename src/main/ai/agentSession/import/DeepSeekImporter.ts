import { KNOWN_FRAGMENT_TYPES, deepseekFiles } from './deepseek'
import { openDeepseekArchive } from './deepseekArchive'
import { deepseekContent } from './deepseekContent'
import type { ConversationImporter, ImportArchive, ImportMessageNode } from './types'

export class DeepSeekImporter implements ConversationImporter {
  readonly id = 'deepseek'
  readonly name = 'DeepSeek'
  readonly emoji = '🐋'

  async open(file: string): Promise<ImportArchive> {
    const archive = await openDeepseekArchive(file)
    return {
      digest: archive.digest,
      sourceIds: archive.index.map((item) => item.id),
      preview: async () => {
        let messages = 0
        const missingFiles: string[] = []
        for (const item of archive.index) {
          let source: Awaited<ReturnType<typeof archive.load>>
          try {
            source = await archive.load(item.id)
          } catch {
            // One malformed conversation must not block preview of the rest.
            // Failures are reported per conversation during import.
            continue
          }
          messages += source.messages.length
          if (messages > 100_000) throw new Error('DeepSeek archive has too many messages')
          for (const attachment of deepseekFiles(source))
            if (attachment.export_path === null) missingFiles.push(attachment.file_name)
        }
        return { messages, missingFiles }
      },
      load: async (sourceId, context) => {
        const source = await archive.load(sourceId)
        const messages: ImportMessageNode[] = []
        const parseTime = (value: string, fallback: number) => {
          const parsed = Date.parse(value)
          return Number.isFinite(parsed) ? parsed : fallback
        }
        const now = Date.now()
        for (const message of source.messages) {
          context.signal.throwIfAborted()
          const content = await deepseekContent(
            message,
            archive.openStream,
            context.files,
            context.saveFile,
            context.signal
          )
          const missingFiles = message.fragments.flatMap((part) =>
            part.type === 'FILE' && 'files' in part && Array.isArray((part as { files?: unknown }).files)
              ? (
                  part as {
                    files: Array<{
                      id: string
                      file_name: string
                      file_size: number
                      export_path: string | null
                      is_image: boolean
                    }>
                  }
                ).files
                  .filter((attachment) => attachment.export_path === null)
                  .map((attachment) => ({
                    id: attachment.id,
                    name: attachment.file_name,
                    size: attachment.file_size,
                    isImage: attachment.is_image
                  }))
              : []
          )
          const inertFragments = message.fragments.flatMap((part) => {
            if (part.type === 'UNKNOWN') {
              const original = (part as { originalType?: unknown }).originalType
              return [typeof original === 'string' ? original : 'UNKNOWN']
            }
            if (!KNOWN_FRAGMENT_TYPES.has(part.type)) return [part.type]
            return []
          })
          messages.push({
            sourceId: String(message.id),
            parentSourceId: message.parent_id === null ? null : String(message.parent_id),
            role: message.role === 'USER' ? 'user' : 'assistant',
            status: message.status === 'FINISHED' ? 'success' : 'error',
            data: {
              parts: content.parts,
              importedHistory: {
                source: 'deepseek',
                messageId: String(message.id),
                insertedAt: message.inserted_at,
                status: message.status,
                missingFiles,
                ...(inertFragments.length ? { inertFragments } : {})
              }
            },
            model:
              message.role === 'ASSISTANT' ? { id: 'imported-history', name: this.name, provider: this.id } : undefined,
            createdAt: parseTime(message.inserted_at, now)
          })
        }
        const createdAt = parseTime(source.inserted_at, now)
        const updatedAt = parseTime(source.updated_at, createdAt)
        return {
          name: source.title || this.name,
          createdAt,
          updatedAt,
          activeSourceId: source.current_message_id === null ? null : String(source.current_message_id),
          messages
        }
      },
      close: archive.close
    }
  }
}
