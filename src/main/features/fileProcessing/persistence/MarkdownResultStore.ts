import { net } from 'electron'

import { application } from '@application'
import { loggerService } from '@logger'
import { atomicWriteFile } from '@main/utils/file'
import { sanitizeRemoteUrl } from '@main/utils/remoteUrlSafety'
import type { AbsoluteFilePath } from '@shared/types/file'
import { redactUrlToOrigin } from '@shared/utils/redaction'

import type { DocumentToMarkdownHandlerOutput } from '../processors/types'
import { persistMineruZip } from './mineruImages'
import { readMarkdownFromResponseZip, withDownloadedZip } from './resultPersistence'

const logger = loggerService.withContext('MarkdownResultStore')

export type MarkdownPersistencePayload = DocumentToMarkdownHandlerOutput

class MarkdownResultStore {
  async persistResultToPath(options: {
    jobId: string
    result: MarkdownPersistencePayload
    path: AbsoluteFilePath
    signal?: AbortSignal
  }): Promise<AbsoluteFilePath> {
    try {
      await this.writeMarkdown(options)
      return options.path
    } catch (error) {
      logger.warn(
        'Markdown result path persistence failed',
        getSafeMarkdownPersistenceErrorForLog(error),
        getMarkdownPersistenceLogContext(options)
      )
      throw error
    }
  }

  private async writeMarkdown(options: {
    path: AbsoluteFilePath
    result: MarkdownPersistencePayload
    signal?: AbortSignal
  }): Promise<void> {
    switch (options.result.kind) {
      case 'markdown':
        return atomicWriteFile(options.path, new TextEncoder().encode(options.result.markdownContent))

      case 'response-zip':
        return atomicWriteFile(
          options.path,
          await this.readMarkdownFromZipResponse(options.result.response, options.signal)
        )

      case 'remote-zip-url': {
        const safeDownloadUrl = sanitizeRemoteUrl(options.result.downloadUrl, options.result.configuredApiHost)
        const response = await net.fetch(safeDownloadUrl, {
          method: 'GET',
          redirect: 'error',
          signal: options.signal
        })

        if (!response.ok) {
          throw new Error(`Markdown result download failed: ${response.status} ${response.statusText}`)
        }

        const contentType = response.headers.get('content-type')
        if (contentType?.split(';')[0].trim().toLowerCase() !== 'application/zip') {
          throw new Error(`Markdown result download returned unexpected content-type: ${contentType}`)
        }

        const { extractImages } = options.result
        if (extractImages !== undefined) {
          return withDownloadedZip(
            { response, tempDir: application.getPath('feature.file_processing.temp'), signal: options.signal },
            (file) => persistMineruZip(file, options.path, extractImages, options.signal)
          )
        }
        return atomicWriteFile(options.path, await this.readMarkdownFromZipResponse(response, options.signal))
      }
    }
  }

  private async readMarkdownFromZipResponse(response: Response, signal?: AbortSignal): Promise<Uint8Array> {
    return await readMarkdownFromResponseZip({
      response,
      tempDir: application.getPath('feature.file_processing.temp'),
      signal
    })
  }
}

export const markdownResultStore = new MarkdownResultStore()

function getMarkdownPersistenceLogContext(options: {
  jobId: string
  result: MarkdownPersistencePayload
}): Record<string, unknown> {
  const context: Record<string, unknown> = {
    jobId: options.jobId,
    resultKind: options.result.kind
  }

  if (options.result.kind === 'remote-zip-url') {
    context.downloadUrl = redactUrlToOrigin(options.result.downloadUrl)
    context.configuredApiHost = options.result.configuredApiHost
  }

  return context
}

function getSafeMarkdownPersistenceErrorForLog(error: unknown): Error {
  if (!(error instanceof Error)) {
    return new Error(String(error))
  }

  if (error.message.startsWith('Markdown result download failed:')) {
    const safeError = new Error('Markdown result download failed')
    safeError.name = error.name
    return safeError
  }

  return error
}
