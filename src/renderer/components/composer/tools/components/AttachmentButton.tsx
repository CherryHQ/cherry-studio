import type { Dispatch, FC, SetStateAction } from 'react'
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { getQuickPanelSearchAliases } from '@renderer/components/composer/quickPanel'
import { ATTACHMENT_TOOLBAR_MANIFEST } from '@renderer/components/composer/tools/toolbarManifests'
import type { ToolLauncherApi } from '@renderer/components/composer/tools/types'
import { toast } from '@renderer/services/toast'
import { filterSupportedFiles } from '@renderer/utils/file'
import { type ComposerAttachment, toComposerAttachments } from '@renderer/utils/message/composerAttachment'

interface Props {
  launcher: ToolLauncherApi
  couldAddImageFile: boolean
  extensions: string[]
  files: ComposerAttachment[]
  setFiles: Dispatch<SetStateAction<ComposerAttachment[]>>
  disabled?: boolean
}

const useAttachmentToolController = ({ launcher, couldAddImageFile, extensions, setFiles, disabled }: Props) => {
  const { t } = useTranslation()
  const [selecting, setSelecting] = useState<boolean>(false)

  const openFileSelectDialog = useCallback(
    async (restoreFocus?: () => void) => {
      if (selecting) {
        return
      }
      // when the number of extensions is greater than 20, use *.* to avoid selecting window lag
      const useAllFiles = extensions.length > 20

      setSelecting(true)
      try {
        const files = await window.api.file.select({
          properties: ['openFile', 'multiSelections'],
          filters: [{ name: 'Files', extensions: useAllFiles ? ['*'] : extensions.map((i) => i.replace('.', '')) }]
        })
        if (!files?.length) return

        const supported = useAllFiles ? await filterSupportedFiles(files, extensions) : files
        if (supported.length) {
          const attachments = toComposerAttachments(supported)
          setFiles((current) => [...current, ...attachments])
        }
        if (supported.length !== files.length) {
          toast.info(t('chat.input.file_not_supported_count', { count: files.length - supported.length }))
        }
      } catch {
        toast.error(t('chat.input.file_error'))
      } finally {
        setSelecting(false)
        window.requestAnimationFrame(() => restoreFocus?.())
      }
    },
    [extensions, selecting, setFiles, t]
  )

  useEffect(() => {
    const isDocumentOnly = !couldAddImageFile
    const disposeLauncher = launcher.registerLaunchers([
      {
        ...ATTACHMENT_TOOLBAR_MANIFEST.toolbar,
        sources: ['popover'],
        label: t('chat.input.upload.attachment'),
        description: '',
        searchAliases: getQuickPanelSearchAliases(t, 'chat.input.upload.attachment', ['upload attachment']),
        tooltip: isDocumentOnly ? t('chat.input.upload.image_not_supported') : undefined,
        suffix: isDocumentOnly ? t('chat.input.upload.document_only') : undefined,
        disabled: disabled || selecting,
        action: ({ inputAdapter }) => {
          void openFileSelectDialog(inputAdapter?.focus)
        }
      }
    ])

    return () => {
      disposeLauncher()
    }
  }, [couldAddImageFile, disabled, launcher, openFileSelectDialog, selecting, t])
}

export const AttachmentToolRuntime: FC<Props> = (props) => {
  useAttachmentToolController(props)
  return null
}
