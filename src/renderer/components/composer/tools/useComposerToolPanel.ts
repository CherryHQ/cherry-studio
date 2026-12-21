import { useComposerLayerActive } from '@renderer/components/composer/ComposerContext'
import { ComposerPanelSymbol } from '@renderer/components/composer/quickPanel'
import { useQuickPanelSession } from '@renderer/components/QuickPanel'

/** An edit keeps the draft mounted. Only the active composer owns the shared panel's rows and actions. */
export function useComposerToolPanel(panelSymbol: string) {
  const isLayerActive = useComposerLayerActive()
  const { isVisible, symbol, open, updateList } = useQuickPanelSession()
  const isActive = isLayerActive && isVisible
  return {
    isRootOpen: isActive && symbol === ComposerPanelSymbol.Root,
    isOpen: isActive && symbol === panelSymbol,
    open,
    updateList
  }
}
