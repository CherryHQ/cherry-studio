export {
  CODE_LANGUAGES,
  CODE_THEME_NAMES,
  normalizeCodeLanguage,
  resolveCodeTheme,
  supportsCodeLanguage
} from './lib/code-highlight/catalog'
export {
  CHERRY_CODE_THEME,
  cherryCodeTheme,
  loadCodeTheme,
  getReactStyleFromToken as getTokenStyle
} from './lib/code-highlight/theme'
export { createSnapshotExecutor, escapeCode, loadCodeHighlightRuntime, plainTokens } from './lib/code-highlight/runtime'
export type { DocumentChange, HighlightRange, SnapshotExecutor, SnapshotRequest } from './lib/code-highlight/runtime'
export type { ThemedToken, Theme, TokensResult } from '@pierre/highlights'
