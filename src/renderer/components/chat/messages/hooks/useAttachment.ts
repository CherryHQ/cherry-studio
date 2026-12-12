import { useCallback } from 'react'
import { useTranslation } from 'react-i18next'

import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import { popup } from '@renderer/services/popup'
import { readTextFile } from '@renderer/utils/file'
import { FILE_TYPE, type FileType } from '@shared/types/file'

const logger = loggerService.withContext('FileAction')

/**
 * 处理附件点击事件：
 * 如果是文本文件，在 Preview 视图中打开，
 * 否则使用默认打开接口
 */
export function useAttachment() {
  const { t } = useTranslation()
  const preview = useCallback(
    async (path: string, title: string, fileType: FileType, extension?: string, opener?: HTMLElement) => {
      try {
        if (fileType === FILE_TYPE.TEXT) {
          const content = await readTextFile(path, { detectEncoding: true })
          let ext = extension
          if (ext?.startsWith('.')) {
            ext = ext.replace('.', '')
          }
          const { default: TextFilePreviewPopup } = await import('@renderer/components/TextFilePreviewPopup')
          void TextFilePreviewPopup.show(content, title, ext, opener)
        } else {
          void ipcApi.request('system.shell.open_path', path)
        }
      } catch (err) {
        logger.error(`Error opening ${path}:`, err as Error)
        void popup.error({ content: t('files.preview.error'), centered: true })
      }
    },
    [t]
  )
  return {
    preview
  }
}
