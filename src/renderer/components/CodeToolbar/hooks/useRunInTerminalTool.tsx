import { Play } from 'lucide-react'
import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'

import type { ActionTool } from '@renderer/components/ActionTools'
import { TOOL_SPECS, useToolManager } from '@renderer/components/ActionTools'
import LoadingIcon from '@renderer/components/icons/LoadingIcon'

interface UseRunInTerminalToolProps {
  enabled: boolean
  isRunning: boolean
  onRun: () => void
  setTools: React.Dispatch<React.SetStateAction<ActionTool[]>>
}

export const useRunInTerminalTool = ({ enabled, isRunning, onRun, setTools }: UseRunInTerminalToolProps) => {
  const { t } = useTranslation()
  const { registerTool, removeTool } = useToolManager(setTools)

  useEffect(() => {
    if (!enabled) return

    registerTool({
      ...TOOL_SPECS['run-in-terminal'],
      icon: isRunning ? <LoadingIcon className="tool-icon" /> : <Play className="tool-icon" />,
      tooltip: t('code_block.run_in_terminal'),
      onClick: () => !isRunning && onRun?.()
    })

    return () => removeTool(TOOL_SPECS['run-in-terminal'].id)
  }, [enabled, isRunning, onRun, registerTool, removeTool, t])
}
