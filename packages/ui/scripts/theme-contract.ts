/**
 * Machine-readable theme contract.
 *
 * Runtime inputs are host-written internal values, not public component roles.
 * Stability and Tailwind exposure are independent decisions:
 * - stable unprefixed product variables are valid defaults for new product code;
 * - migration variables exist only to preserve historical rendering while
 *   consumers are replaced;
 * - Tailwind color variables are generated only for roles used as utilities.
 */

export const RUNTIME_THEME_INPUT_TOKENS = ['primary', 'primary-foreground'] as const

export const SHADCN_COLOR_TOKENS = [
  'background',
  'foreground',
  'card',
  'card-foreground',
  'popover',
  'popover-foreground',
  'primary',
  'primary-foreground',
  'secondary',
  'secondary-foreground',
  'muted',
  'muted-foreground',
  'accent',
  'accent-foreground',
  'destructive',
  'destructive-foreground',
  'border',
  'input',
  'ring',
  'chart-1',
  'chart-2',
  'chart-3',
  'chart-4',
  'chart-5',
  'chart-6',
  'chart-7',
  'chart-8',
  'sidebar',
  'sidebar-foreground',
  'sidebar-primary',
  'sidebar-primary-foreground',
  'sidebar-accent',
  'sidebar-accent-foreground',
  'sidebar-border',
  'sidebar-ring'
] as const

export const SHADCN_VARIABLE_TOKENS = [...SHADCN_COLOR_TOKENS, 'radius'] as const

export const SHADCN_SURFACE_PAIRS = [
  ['background', 'foreground'],
  ['card', 'card-foreground'],
  ['popover', 'popover-foreground'],
  ['primary', 'primary-foreground'],
  ['secondary', 'secondary-foreground'],
  ['muted', 'muted-foreground'],
  ['accent', 'accent-foreground'],
  ['destructive', 'destructive-foreground'],
  ['sidebar', 'sidebar-foreground'],
  ['sidebar-primary', 'sidebar-primary-foreground'],
  ['sidebar-accent', 'sidebar-accent-foreground']
] as const

export const CHERRY_PRODUCT_VARIABLE_TOKENS = [
  /* Shared product semantics */
  'background-subtle',
  'foreground-tertiary',
  'foreground-disabled',
  'border-subtle',
  'border-strong',
  'border-selected',
  'link',

  /* Feedback */
  'success',
  'success-subtle',
  'success-subtle-foreground',
  'success-border',
  'warning',
  'warning-subtle',
  'warning-subtle-foreground',
  'warning-border',
  'info',
  'info-subtle',
  'info-subtle-foreground',
  'info-border',
  'error',
  'error-subtle',
  'error-subtle-foreground',
  'error-border',

  /* Product domains */
  'code-block',
  'inline-code',
  'inline-code-foreground',
  'cherry-code-background',
  'cherry-code-foreground',
  'cherry-code-muted',
  'cherry-code-selection',
  'cherry-code-keyword',
  'cherry-code-string',
  'cherry-code-constant',
  'cherry-code-type',
  'cherry-code-function',
  'cherry-code-tag',
  'cherry-code-link',
  'cherry-code-inserted',
  'cherry-code-deleted',
  'reference',
  'reference-foreground',
  'reference-subtle',
  'highlight',
  'highlight-foreground',
  'highlight-accent',
  'markdown-important',
  'chat-message-well',
  'chat-message-well-solid',
  'chat-user',
  'composer-surface',
  'resource-list-row-hover',
  'resource-list-row-active',
  'resource-list-row-active-foreground',
  'resource-list-row-selected',
  'resource-list-row-selected-foreground',
  'illustration-1',
  'illustration-2',
  'illustration-3',
  'illustration-4',
  'illustration-5',
  'illustration-6',
  'illustration-7',
  'illustration-8'
] as const

export const CHERRY_PRODUCT_COLOR_TOKENS = [
  'background-subtle',
  'chat-message-well',
  'chat-message-well-solid',
  'composer-surface',
  'foreground-tertiary',
  'foreground-disabled',
  'border-subtle',
  'border-strong',
  'border-selected',
  'link',
  'success',
  'success-subtle',
  'success-subtle-foreground',
  'success-border',
  'warning',
  'warning-subtle',
  'warning-subtle-foreground',
  'warning-border',
  'info',
  'info-subtle',
  'info-subtle-foreground',
  'info-border',
  'error',
  'error-subtle',
  'error-subtle-foreground',
  'error-border',
  'resource-list-row-hover',
  'resource-list-row-active',
  'resource-list-row-active-foreground',
  'resource-list-row-selected',
  'resource-list-row-selected-foreground',
  'illustration-1',
  'illustration-2',
  'illustration-3',
  'illustration-4',
  'illustration-5',
  'illustration-6',
  'illustration-7',
  'illustration-8'
] as const

/**
 * Frozen Tailwind compatibility surface for historical semantic utilities.
 * These lists are shrink-only: adding a foundation token must not expose a
 * new utility unless an existing compatibility consumer requires it.
 */
export const COMPATIBILITY_SEMANTIC_COLOR_TOKENS = [
  'destructive-hover',
  'secondary-hover',
  'secondary-active',
  'ghost-active'
] as const

export const COMPATIBILITY_STATUS_COLOR_TOKENS = [] as const

export const COMPATIBILITY_COLOR_TOKENS = [
  ...COMPATIBILITY_SEMANTIC_COLOR_TOKENS,
  ...COMPATIBILITY_STATUS_COLOR_TOKENS
] as const

export const CHERRY_PRODUCT_SURFACE_PAIRS = [
  ['success-subtle', 'success-subtle-foreground'],
  ['warning-subtle', 'warning-subtle-foreground'],
  ['info-subtle', 'info-subtle-foreground'],
  ['error-subtle', 'error-subtle-foreground'],
  ['inline-code', 'inline-code-foreground'],
  ['reference', 'reference-foreground'],
  ['highlight', 'highlight-foreground'],
  ['resource-list-row-active', 'resource-list-row-active-foreground'],
  ['resource-list-row-selected', 'resource-list-row-selected-foreground']
] as const
