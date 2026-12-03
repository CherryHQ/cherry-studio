/**
 * Public width presets exposed across the right-panel boundary. Host shell
 * policies may extend this union with internal-only presets (such as
 * `'navigation-list'`) without leaking them to plugins.
 */
export type RightPanePublicWidthPreset = 'inspector' | 'profile'

export type RightPanelReadiness = 'ready' | 'pending' | 'unavailable'

export type RightPanelHeaderMode = 'shell' | 'content'
