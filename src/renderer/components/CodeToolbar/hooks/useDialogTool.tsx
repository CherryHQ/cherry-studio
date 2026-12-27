import { Scan } from 'lucide-react'
import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'

import type { ActionTool } from '@renderer/components/ActionTools'
import { TOOL_SPECS, useToolManager } from '@renderer/components/ActionTools'
import type { BasicPreviewHandles } from '@renderer/components/Preview/types'

interface UseDialogToolProps {
  showPreviewTools?: boolean
  previewRef: React.RefObject<BasicPreviewHandles | null>
  /**
   * Image readiness reported by the preview via `onImageReadyChange`. `undefined`
   * means the preview does not report it, so the action stays available.
   */
  previewImageReady?: boolean
  setTools: React.Dispatch<React.SetStateAction<ActionTool[]>>
}

export const useDialogTool = ({ showPreviewTools, previewRef, previewImageReady, setTools }: UseDialogToolProps) => {
  const { t } = useTranslation()
  const { registerTool, removeTool } = useToolManager(setTools)

  useEffect(() => {
    if (showPreviewTools !== true || previewImageReady === false) return

    registerTool({
      ...TOOL_SPECS.dialog,
      icon: <Scan className="tool-icon" />,
      tooltip: t('preview.dialog'),
      onClick: () => void previewRef.current?.dialog()
    })

    return () => removeTool(TOOL_SPECS.dialog.id)
  }, [previewImageReady, previewRef, registerTool, removeTool, showPreviewTools, t])
}
