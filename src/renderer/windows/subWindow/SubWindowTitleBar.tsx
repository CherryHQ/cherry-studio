import { BackButton } from '@renderer/components/BackButton'
import { SubWindowControls } from '@renderer/components/layout/SubWindowControls'
import { SubWindowTitle } from '@renderer/components/layout/SubWindowTitle'
import { isLinux, isMac, isWin } from '@renderer/utils/platform'
import { cn } from '@renderer/utils/style'
import { SUB_WINDOW_TITLE_BAR_HEIGHT } from '@shared/utils/window'

/**
 * Standalone title bar shared by every detached page. It owns the OS drag region, macOS
 * traffic-light inset, current route title, and window-level pin / back-to-main controls.
 * Page navbars render below it unchanged from their embedded layout.
 */
export const SubWindowTitleBar = ({ isFullscreen, onBack }: { isFullscreen: boolean; onBack?: () => void }) => (
  <header
    style={{
      height: SUB_WINDOW_TITLE_BAR_HEIGHT,
      minHeight: (isWin || isLinux) && !isFullscreen ? 'env(titlebar-area-height, 0px)' : undefined
    }}
    className={cn(
      'relative flex w-full shrink-0 items-center gap-2 bg-background select-none [-webkit-app-region:drag]',
      // Draw the divider without shifting the center of the title and buttons.
      "after:pointer-events-none after:absolute after:inset-x-0 after:bottom-0 after:border-b after:border-border-subtle after:content-['']",
      // Reserve the top-right corner for the OS window controls overlay (0px on macOS).
      isWin && !isFullscreen
        ? 'pr-[calc(0.25rem+var(--window-controls-width,0px))]'
        : 'pr-[calc(0.5rem+var(--window-controls-width,0px))]',
      // macOS native traffic lights are hidden in fullscreen, so `env(titlebar-area-x)`
      // collapses to 0 — fall back to the plain inset instead of hugging the left edge.
      // Linux WCO controls may sit on the left (x > 0) or right (x = 0).
      isMac && !isFullscreen
        ? 'pl-[env(titlebar-area-x)]'
        : isLinux
          ? 'pl-[calc(0.5rem+env(titlebar-area-x,0px))]'
          : 'pl-2'
    )}>
    {onBack && <BackButton onClick={onBack} />}
    <SubWindowTitle className="min-w-0 flex-1" />
    <div className="flex shrink-0 items-center gap-0.5 [-webkit-app-region:no-drag]">
      <SubWindowControls />
    </div>
  </header>
)
