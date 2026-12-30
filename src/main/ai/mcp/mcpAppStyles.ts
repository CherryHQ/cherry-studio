import type { McpUiStyles } from '@modelcontextprotocol/ext-apps/app-bridge'

/**
 * Light/dark shell canvas colors matching Cherry Studio's card (`--card`) and
 * opaque conversation surface (`--chat-message-well-solid`) tokens.
 */
export const MCP_APP_SHELL_BACKGROUND = {
  bordered: 'light-dark(oklch(1 0 0), oklch(0.2 0 0))',
  borderless: 'light-dark(oklch(1 0 0), #141414)'
} as const

/**
 * Standardized MCP Apps CSS variables mapped from Cherry Studio's design tokens
 * (`packages/ui/src/styles/tokens/`). Color tokens use CSS `light-dark()` per
 * the MCP Apps specification so views adapt automatically to `hostContext.theme`.
 */
export const MCP_APP_HOST_STYLE_VARIABLES: McpUiStyles = {
  // Background colors
  '--color-background-primary': MCP_APP_SHELL_BACKGROUND.bordered,
  '--color-background-secondary': 'light-dark(oklch(0.97 0 0), oklch(0.2393 0 0))',
  '--color-background-tertiary': 'light-dark(oklch(0.92 0 0), oklch(0.27 0 0))',
  '--color-background-inverse': 'light-dark(oklch(0.213 0 0), oklch(0.931 0 0))',
  '--color-background-ghost': 'transparent',
  '--color-background-info': 'light-dark(oklch(0.97 0.014 255), oklch(0.38 0.136 265))',
  '--color-background-danger': 'light-dark(oklch(0.97 0.014 17), oklch(0.4 0.135 26))',
  '--color-background-success': 'light-dark(oklch(0.98 0.016 156), oklch(0.39 0.089 153))',
  '--color-background-warning': 'light-dark(oklch(0.99 0.022 95), oklch(0.41 0.104 46))',
  '--color-background-disabled': 'light-dark(oklch(0 0 0 / 0.05), oklch(1 0 0 / 0.1))',

  // Text colors
  '--color-text-primary': 'light-dark(oklch(0.213 0 0), oklch(0.931 0 0))',
  '--color-text-secondary': 'light-dark(oklch(0.556 0 0), oklch(0.708 0 0))',
  '--color-text-tertiary': 'light-dark(oklch(0.669 0 0), oklch(0.559 0 0))',
  '--color-text-inverse': 'light-dark(oklch(0.985 0 0), oklch(0.205 0 0))',
  '--color-text-ghost': 'light-dark(oklch(0.556 0 0), oklch(0.708 0 0))',
  '--color-text-info': 'light-dark(oklch(0.42 0.181 266), oklch(0.93 0.03 255))',
  '--color-text-danger': 'light-dark(oklch(0.44 0.16 27), oklch(0.93 0.031 18))',
  '--color-text-success': 'light-dark(oklch(0.45 0.107 151), oklch(0.96 0.041 157))',
  '--color-text-warning': 'light-dark(oklch(0.47 0.124 47), oklch(0.96 0.057 96))',
  '--color-text-disabled': 'light-dark(oklch(0.669 0 0), oklch(0.559 0 0))',

  // Border colors
  '--color-border-primary': 'light-dark(oklch(0 0 0 / 0.1), oklch(1 0 0 / 0.1))',
  '--color-border-secondary': 'light-dark(oklch(0 0 0 / 0.2), oklch(1 0 0 / 0.2))',
  '--color-border-tertiary': 'light-dark(oklch(0 0 0 / 0.04), oklch(1 0 0 / 0.05))',
  '--color-border-inverse': 'light-dark(oklch(1 0 0 / 0.2), oklch(0 0 0 / 0.2))',
  '--color-border-ghost': 'transparent',
  '--color-border-info': 'light-dark(oklch(0.88 0.058 254), oklch(0.49 0.215 264))',
  '--color-border-danger': 'light-dark(oklch(0.88 0.062 18), oklch(0.51 0.192 28))',
  '--color-border-success': 'light-dark(oklch(0.92 0.081 156), oklch(0.52 0.137 150))',
  '--color-border-warning': 'light-dark(oklch(0.93 0.114 96), oklch(0.55 0.145 49))',
  '--color-border-disabled': 'light-dark(oklch(0 0 0 / 0.04), oklch(1 0 0 / 0.05))',

  // Ring colors
  '--color-ring-primary': 'light-dark(oklch(0.55 0.208 146), oklch(0.77 0.208 146))',
  '--color-ring-secondary': 'light-dark(oklch(0 0 0 / 0.3), oklch(1 0 0 / 0.3))',
  '--color-ring-inverse': 'light-dark(oklch(1 0 0), oklch(0.2 0 0))',
  '--color-ring-info': 'light-dark(oklch(0.63 0.186 260), oklch(0.72 0.143 254))',
  '--color-ring-danger': 'light-dark(oklch(0.58 0.214 27), oklch(0.71 0.166 22))',
  '--color-ring-success': 'light-dark(oklch(0.72 0.192 149), oklch(0.8 0.182 152))',
  '--color-ring-warning': 'light-dark(oklch(0.77 0.165 71), oklch(0.83 0.164 84))',

  // Typography
  '--font-sans': "Inter, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
  '--font-mono': "ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, 'Liberation Mono', monospace",
  '--font-weight-normal': '400',
  '--font-weight-medium': '500',
  '--font-weight-semibold': '600',
  '--font-weight-bold': '700',
  '--font-text-xs-size': '0.75rem',
  '--font-text-sm-size': '0.875rem',
  '--font-text-md-size': '1rem',
  '--font-text-lg-size': '1.125rem',
  '--font-heading-xs-size': '1.25rem',
  '--font-heading-sm-size': '1.5rem',
  '--font-heading-md-size': '2rem',
  '--font-heading-lg-size': '2.5rem',
  '--font-heading-xl-size': '3rem',
  '--font-heading-2xl-size': '3.75rem',
  '--font-heading-3xl-size': '4.5rem',
  '--font-text-xs-line-height': '1.25rem',
  '--font-text-sm-line-height': '1.5rem',
  '--font-text-md-line-height': '1.5rem',
  '--font-text-lg-line-height': '1.75rem',
  '--font-heading-xs-line-height': '2rem',
  '--font-heading-sm-line-height': '2.5rem',
  '--font-heading-md-line-height': '3rem',
  '--font-heading-lg-line-height': '3.75rem',
  '--font-heading-xl-line-height': '5rem',
  '--font-heading-2xl-line-height': '5.5rem',
  '--font-heading-3xl-line-height': '6rem',

  // Border radius, border width, shadows
  '--border-radius-xs': '0.125rem',
  '--border-radius-sm': '0.375rem',
  '--border-radius-md': '0.5rem',
  '--border-radius-lg': '0.625rem',
  '--border-radius-xl': '0.875rem',
  '--border-radius-full': '9999px',
  '--border-width-regular': '1px',
  '--shadow-hairline': '0 1px 2px 0 oklch(0 0 0 / 0.05)',
  '--shadow-sm': '0 1px 3px 0 oklch(0 0 0 / 0.1), 0 1px 2px -1px oklch(0 0 0 / 0.1)',
  '--shadow-md': '0 4px 6px -1px oklch(0 0 0 / 0.1), 0 2px 4px -2px oklch(0 0 0 / 0.1)',
  '--shadow-lg': '0 10px 15px -3px oklch(0 0 0 / 0.1), 0 4px 6px -4px oklch(0 0 0 / 0.1)'
}
