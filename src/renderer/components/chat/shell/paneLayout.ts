import type { RightPanePublicWidthPreset } from '@cherrystudio/protocol/ui/right-panel'

export const CHAT_SHELL_PANE_WIDTH = 'var(--assistants-width)'
export const CHAT_CENTER_MIN_USABLE_WIDTH = 360
/** Hard floor for the center column once the right pane has yielded down to its minimum. */
export const CHAT_CENTER_FLOOR_WIDTH = 200
export const CHAT_SHELL_TRANSITION = {
  duration: 0.3,
  ease: 'easeInOut'
} as const

export type ChatPanePosition = 'left' | 'right'

export interface MainRegionSize {
  width: number
  height: number
}

export const RESOURCE_LIST_PANE_DEFAULT_WIDTH = 240
export const RESOURCE_LIST_PANE_MIN_WIDTH = 200
// Leave room for the macOS traffic lights, the sidebar toggle, and the three toolbar buttons.
export const MINIMAL_MAC_RESOURCE_LIST_PANE_MIN_WIDTH = 232
export const RESOURCE_LIST_PANE_MAX_WIDTH = 360
export const RESOURCE_LIST_PANE_COLLAPSE_DRAG_THRESHOLD = 200
export const RESOURCE_LIST_PANE_AUTO_COLLAPSE_WIDTH = 540
export const RESOURCE_LIST_PANE_CACHE_KEY = 'ui.chat.sidebar.width'
export const RESOURCE_LIST_PANE_WINDOW_CACHE_KEY = 'ui.window.chat.sidebar.width'

export const ARTIFACT_RIGHT_PANE_MIN_WIDTH = 255
export const ARTIFACT_RIGHT_PANE_CLOSE_DRAG_OVERSHOOT = 80
export const ARTIFACT_RIGHT_PANE_DEFAULT_WIDTH = 280
export const ARTIFACT_RIGHT_PANE_CACHE_KEY = 'ui.chat.artifact_pane.width'

/**
 * The topic/session list borrows the right pane but is a list, not an artifact: it keeps the left
 * list's width envelope and its own persisted width, so dragging one never resizes the other.
 */
export const RESOURCE_LIST_RIGHT_PANE_CACHE_KEY = 'ui.chat.resource_pane.width'

/** The Assistant / Agent profile: wider floor than the inspector, capped so the chat keeps the room. */
export const PROFILE_RIGHT_PANE_MIN_WIDTH = 300
export const PROFILE_RIGHT_PANE_MAX_WIDTH = 440
export const PROFILE_RIGHT_PANE_CACHE_KEY = 'ui.chat.profile_pane.width'

export const BROWSER_RIGHT_PANE_CACHE_KEY = 'ui.chat.browser_pane.width'
export const BROWSER_RIGHT_PANE_WINDOW_CACHE_KEY = 'ui.window.chat.browser_pane.width'

export type RightPaneResizeCacheKey =
  | typeof ARTIFACT_RIGHT_PANE_CACHE_KEY
  | typeof RESOURCE_LIST_RIGHT_PANE_CACHE_KEY
  | typeof PROFILE_RIGHT_PANE_CACHE_KEY
  | typeof BROWSER_RIGHT_PANE_CACHE_KEY

const RIGHT_PANE_WINDOW_CACHE_KEY = {
  [ARTIFACT_RIGHT_PANE_CACHE_KEY]: 'ui.window.chat.artifact_pane.width',
  [RESOURCE_LIST_RIGHT_PANE_CACHE_KEY]: 'ui.window.chat.resource_pane.width',
  [PROFILE_RIGHT_PANE_CACHE_KEY]: 'ui.window.chat.profile_pane.width',
  [BROWSER_RIGHT_PANE_CACHE_KEY]: BROWSER_RIGHT_PANE_WINDOW_CACHE_KEY
} as const

export function getRightPaneWindowCacheKey<K extends RightPaneResizeCacheKey>(
  cacheKey: K
): (typeof RIGHT_PANE_WINDOW_CACHE_KEY)[K] {
  return RIGHT_PANE_WINDOW_CACHE_KEY[cacheKey]
}

/**
 * Named width policies for the shared right pane. Panels pick a preset by name; the envelope
 * and the persisted key behind each name are owned here, so width policy never becomes
 * per-panel configuration.
 *
 * - `inspector` — artifacts, branches, traces: content sized for reading, its own wide envelope.
 * - `navigation-list` — the topic/session list: a list, so it mirrors the left list's envelope
 *   and keeps a separate persisted width; dragging one never resizes the other.
 * - `profile` — the Assistant / Agent profile: a bounded card column with its own persisted width.
 */
export type RightPaneWidthPreset = RightPanePublicWidthPreset | 'navigation-list' | 'browser'

export type RightPaneWidthPolicy = {
  preset?: RightPaneWidthPreset
  cacheKey: RightPaneResizeCacheKey
  windowCacheKey: (typeof RIGHT_PANE_WINDOW_CACHE_KEY)[RightPaneResizeCacheKey]
  minWidth: number
  maxWidth?: number
}

const RIGHT_PANE_WIDTH_PRESETS = {
  inspector: {
    preset: 'inspector',
    cacheKey: ARTIFACT_RIGHT_PANE_CACHE_KEY,
    windowCacheKey: RIGHT_PANE_WINDOW_CACHE_KEY[ARTIFACT_RIGHT_PANE_CACHE_KEY],
    minWidth: ARTIFACT_RIGHT_PANE_MIN_WIDTH,
    maxWidth: undefined
  },
  'navigation-list': {
    preset: 'navigation-list',
    cacheKey: RESOURCE_LIST_RIGHT_PANE_CACHE_KEY,
    windowCacheKey: RIGHT_PANE_WINDOW_CACHE_KEY[RESOURCE_LIST_RIGHT_PANE_CACHE_KEY],
    minWidth: RESOURCE_LIST_PANE_MIN_WIDTH,
    maxWidth: RESOURCE_LIST_PANE_MAX_WIDTH
  },
  profile: {
    preset: 'profile',
    cacheKey: PROFILE_RIGHT_PANE_CACHE_KEY,
    windowCacheKey: RIGHT_PANE_WINDOW_CACHE_KEY[PROFILE_RIGHT_PANE_CACHE_KEY],
    minWidth: PROFILE_RIGHT_PANE_MIN_WIDTH,
    maxWidth: PROFILE_RIGHT_PANE_MAX_WIDTH
  },
  browser: {
    preset: 'browser',
    cacheKey: BROWSER_RIGHT_PANE_CACHE_KEY,
    windowCacheKey: BROWSER_RIGHT_PANE_WINDOW_CACHE_KEY,
    minWidth: ARTIFACT_RIGHT_PANE_MIN_WIDTH,
    maxWidth: undefined
  }
} as const satisfies Record<RightPaneWidthPreset, RightPaneWidthPolicy>

export const DEFAULT_RIGHT_PANE_WIDTH_PRESET: RightPaneWidthPreset = 'inspector'

export function getRightPaneWidthPolicy(preset: RightPaneWidthPreset = DEFAULT_RIGHT_PANE_WIDTH_PRESET) {
  return RIGHT_PANE_WIDTH_PRESETS[preset]
}

export function resolveRightPaneWidth(
  policy: RightPaneWidthPolicy,
  storedWidth: number | null,
  shellWidth: number | null
): number {
  const width =
    storedWidth ??
    (policy.preset === 'browser' && shellWidth !== null
      ? Math.round(shellWidth / 3)
      : ARTIFACT_RIGHT_PANE_DEFAULT_WIDTH)
  return Math.min(policy.maxWidth ?? Infinity, Math.max(policy.minWidth, Math.round(width)))
}

export const CHAT_NARROW_DEFAULT_WIDTH = 800
export const CHAT_NARROW_MIN_WIDTH = 600
export const CHAT_NARROW_MAX_WIDTH = 2000
export const CHAT_NARROW_SIDE_PADDING_TOTAL = 48
export const CHAT_NARROW_WIDTH_CACHE_KEY = 'ui.chat.narrow_width'
export const CHAT_NARROW_WIDTH_WINDOW_CACHE_KEY = 'ui.window.chat.narrow_width'
export const CHAT_NARROW_WIDTH_CSS_VAR = '--chat-narrow-width'
