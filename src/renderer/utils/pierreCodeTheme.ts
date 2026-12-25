import { registerCustomTheme } from '@pierre/diffs'

import { CHERRY_CODE_THEME, cherryCodeTheme } from '@cherrystudio/ui/code-highlight'

// The worker pool resolves themes on the main thread, so one registration covers workers too.
registerCustomTheme(CHERRY_CODE_THEME, () => Promise.resolve(cherryCodeTheme), 'zed')

/**
 * Line numbers scroll with the code: a sticky gutter would need an opaque fill that cannot match the host.
 * Floating widgets such as search derive their fill from `--diffs-bg`, so give them the popover surface.
 * The active line gets a neutral fill and a foreground line number instead of Pierre's outline and diff blue.
 * The no-newline marker uses the muted foreground role rather than an opacity fade, keeping its weight readable.
 */
export const CHERRY_EDITOR_CSS =
  '[data-gutter]{position:relative}[data-editor-widget]{--diffs-bg:var(--popover)}' +
  '[data-no-newline] span{opacity:1;color:var(--muted-foreground)}' +
  ':is([data-line],[data-column-number])[data-editor-active-line]{--diffs-computed-editor-active-line-bg:var(--accent)}' +
  // The editor's outline rule is unlayered and beats this layer, so clear the border colour it reads instead.
  '[data-line]{--diffs-editor-line-highlight-border:transparent}' +
  '[data-column-number][data-editor-active-line]{color:var(--foreground)}'

/**
 * A neutral chip centred between line number and code instead of Pierre's filled block
 * (which spills into code and renders "+" in a background colour the Cherry theme makes transparent).
 */
export const COMMENT_BUTTON_CSS =
  '[data-utility-button]{background-color:color-mix(in oklch,var(--foreground) 10%,transparent);color:var(--foreground);width:14px;height:calc(1lh - 4px);margin-block:2px;margin-right:-8px;border-radius:4px}' +
  '[data-utility-button]:hover{background-color:color-mix(in oklch,var(--foreground) 20%,transparent)}' +
  '[data-utility-button] [data-icon]{width:12px;height:12px}' +
  commentMarginCSS('[data-disable-line-numbers]')

function commentMarginCSS(scope: string): string {
  // Without line numbers, reserve a margin so the button is clear of the code and the pane's resize edge.
  return (
    `${scope} [data-column-number]{min-width:24px}` +
    `${scope} [data-gutter-utility-slot]{left:10px}` +
    `${scope} [data-utility-button]{margin-right:0}`
  )
}

export function excerptGutterCSS(scope: string, commentable: boolean): string {
  // Mirror Pierre's disabled gutter on just one split column.
  return (
    `${scope} :is([data-gutter-buffer],[data-column-number]){min-width:4px;padding:0}` +
    `${scope} [data-gutter-buffer]::before{min-width:0}` +
    `${scope} [data-line-number-content]{display:none}` +
    (commentable
      ? `${scope} [data-gutter-utility-slot]{right:unset;justify-content:flex-start}` + commentMarginCSS(scope)
      : '')
  )
}
