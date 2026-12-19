import { useCallback, useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { sanitizeUrl } from 'strict-url-sanitise'

import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { formatErrorMessageWithPrefix } from '@renderer/utils/error'
import { normalizeFilePreviewPath } from '@renderer/utils/filePreview'
import { normalizeKnowledgeError } from '@renderer/utils/knowledgeError'
import {
  getKnowledgePathBasename,
  getKnowledgeItemDisplayTitle,
  type KnowledgeItem
} from '@shared/data/types/knowledge'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { knowledgeErrorCodes } from '@shared/ipc/errors/knowledge'

import type { KnowledgeFilePreviewTarget } from '../types'

const logger = loggerService.withContext('usePreviewKnowledgeSource')

const sanitizeHttpUrl = (source: string): string | null => {
  try {
    const sanitizedUrl = sanitizeUrl(source)
    const url = new URL(sanitizedUrl)

    return url.protocol === 'http:' || url.protocol === 'https:' ? sanitizedUrl : null
  } catch {
    return null
  }
}

export const usePreviewKnowledgeSource = (
  onPreviewFile: (target: KnowledgeFilePreviewTarget) => void,
  navigationKey: string | null = null
) => {
  const { t } = useTranslation()
  const requestVersionRef = useRef(0)
  const invalidatePreviewRequests = useCallback(() => {
    requestVersionRef.current += 1
  }, [])

  useEffect(() => {
    return invalidatePreviewRequests
  }, [invalidatePreviewRequests, navigationKey])

  const previewSource = useCallback(
    async (item: KnowledgeItem, variant?: 'processed'): Promise<void> => {
      const requestVersion = ++requestVersionRef.current
      const isCurrentRequest = () => requestVersionRef.current === requestVersion
      const source = item.data.source.trim()

      if (!source) {
        toast.warning(t('knowledge.data_source.preview.unavailable'))
        return
      }

      try {
        if (item.type === 'file' || (item.type === 'url' && item.data.relativePath)) {
          const physicalPath = await ipcApi.request('knowledge.get_file_path', {
            itemId: item.id,
            ...(variant ? { variant } : {})
          })
          if (!isCurrentRequest()) return
          onPreviewFile({
            fileName:
              variant === 'processed' ? getKnowledgePathBasename(physicalPath) : getKnowledgeItemDisplayTitle(item),
            filePath: normalizeFilePreviewPath(physicalPath)
          })
          return
        }

        if (item.type === 'url') {
          const previewUrl = sanitizeHttpUrl(source)
          if (!previewUrl) {
            toast.warning(t('knowledge.data_source.preview.unavailable'))
            return
          }

          await window.api.shell.openExternal(previewUrl)
          return
        }

        await ipcApi.request('system.shell.open_path', source)
      } catch (error) {
        if (!isCurrentRequest()) return
        const previewError = normalizeKnowledgeError(error)

        logger.error('Failed to preview knowledge source', previewError, {
          itemId: item.id,
          itemType: item.type,
          source
        })
        if (error instanceof IpcError && error.code === knowledgeErrorCodes.SOURCE_PATH_UNAVAILABLE) {
          toast.warning(t('knowledge.data_source.preview.unavailable'))
          return
        }
        toast.error(formatErrorMessageWithPrefix(previewError, t('knowledge.data_source.preview.failed')))
      }
    },
    [onPreviewFile, t]
  )

  return {
    invalidatePreviewRequests,
    previewSource
  }
}
