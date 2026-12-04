import { nativeImage, nativeTheme } from 'electron'

import { isLinux, isMac, isWin } from '@main/core/platform'
import { getTitleBarOverlay } from '@main/core/window/titleBarOverlay'
import type { WindowOptions } from '@main/core/window/types'
import { getWindowsBackgroundMaterial } from '@main/utils/windowUtil'

import iconPath from '../../../build/icon.png?asset'

const linuxIcon = isLinux ? nativeImage.createFromPath(iconPath) : undefined
// Matches the renderer's main tab bar height (AppShellTabBar).
const MAIN_TITLE_BAR_HEIGHT = 44

export function usesTitleBarOverlay(systemTitleBar: boolean): boolean {
  return isWin || (isLinux && !systemTitleBar)
}

export function getMainWindowOptions(zoomFactor: number, systemTitleBar: boolean): WindowOptions {
  const backgroundMaterial = getWindowsBackgroundMaterial()
  return {
    darkTheme: nativeTheme.shouldUseDarkColors,
    ...(isLinux && { icon: linuxIcon }),
    ...(usesTitleBarOverlay(systemTitleBar) && {
      titleBarStyle: 'hidden',
      titleBarOverlay: getTitleBarOverlay(MAIN_TITLE_BAR_HEIGHT)
    }),
    ...(backgroundMaterial && { backgroundMaterial }),
    ...(!isMac && !backgroundMaterial && { backgroundColor: nativeTheme.shouldUseDarkColors ? '#181818' : '#FFFFFF' }),
    webPreferences: { zoomFactor }
  }
}
