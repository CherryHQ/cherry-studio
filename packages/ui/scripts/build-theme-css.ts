import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  CHERRY_PRODUCT_COLOR_TOKENS,
  COMPATIBILITY_SEMANTIC_COLOR_TOKENS,
  COMPATIBILITY_STATUS_COLOR_TOKENS,
  SHADCN_COLOR_TOKENS
} from './theme-contract'

export {
  CHERRY_PRODUCT_COLOR_TOKENS,
  CHERRY_PRODUCT_SURFACE_PAIRS,
  CHERRY_PRODUCT_VARIABLE_TOKENS,
  COMPATIBILITY_COLOR_TOKENS,
  COMPATIBILITY_SEMANTIC_COLOR_TOKENS,
  COMPATIBILITY_STATUS_COLOR_TOKENS,
  RUNTIME_THEME_INPUT_TOKENS,
  SHADCN_COLOR_TOKENS,
  SHADCN_SURFACE_PAIRS,
  SHADCN_VARIABLE_TOKENS
} from './theme-contract'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const STYLES_DIR = path.resolve(__dirname, '../src/styles')
const THEME_OUTPUT_PATH = path.join(STYLES_DIR, 'theme.css')
const IMPORT_RE = /@import\s+['"]([^'"]+)['"];?/g
const DARK_BLOCK_RE = /^\.dark \{\n([\s\S]*?)^\}\n/gm

const RADIUS_LINES = [
  '--radius-4xs: var(--cs-radius-4xs);',
  '--radius-3xs: var(--cs-radius-3xs);',
  '--radius-2xs: var(--cs-radius-2xs);',
  '--radius-xs: var(--cs-radius-xs);',
  '--radius-sm: calc(var(--radius) * 0.6);',
  '--radius-md: calc(var(--radius) * 0.8);',
  '--radius-lg: var(--radius);',
  '--radius-xl: calc(var(--radius) * 1.4);',
  '--radius-2xl: calc(var(--radius) * 1.8);',
  '--radius-3xl: calc(var(--radius) * 2.2);',
  '--radius-4xl: calc(var(--radius) * 2.6);',
  '--radius-full: var(--cs-radius-round);',
  '--radius-round: var(--cs-radius-round);'
]

const SPACING_COMMENT_LINES = [
  '/* Keep spacing opt-in for now to avoid overriding Tailwind container names. */',
  '/* --spacing-5xs: var(--cs-size-5xs);',
  '--spacing-4xs: var(--cs-size-4xs);',
  '--spacing-3xs: var(--cs-size-3xs);',
  '--spacing-2xs: var(--cs-size-2xs);',
  '--spacing-xs: var(--cs-size-xs);',
  '--spacing-sm: var(--cs-size-sm);',
  '--spacing-md: var(--cs-size-md);',
  '--spacing-lg: var(--cs-size-lg);',
  '--spacing-xl: var(--cs-size-xl);',
  '--spacing-2xl: var(--cs-size-2xl);',
  '--spacing-3xl: var(--cs-size-3xl);',
  '--spacing-4xl: var(--cs-size-4xl);',
  '--spacing-5xl: var(--cs-size-5xl);',
  '--spacing-6xl: var(--cs-size-6xl);',
  '--spacing-7xl: var(--cs-size-7xl);',
  '--spacing-8xl: var(--cs-size-8xl); */'
]

const ANIMATION_LINES = [
  '--animate-checkbox-bounce: checkbox-bounce 300ms cubic-bezier(0.4, 0, 0.2, 1);',
  '--animate-checkbox-icon-in: checkbox-icon-in 160ms ease-out both;',
  '--animate-selector-content-in: selector-content-fade-in 150ms ease-out both;',
  '--animate-selector-content-out: selector-content-fade-out 120ms ease-in both;',
  '--animate-selector-panel-in: selector-panel-enter 150ms cubic-bezier(0.16, 1, 0.3, 1) both;',
  '--animate-selector-panel-out: selector-panel-exit 120ms ease-in both;',
  '',
  '@keyframes checkbox-bounce {',
  '  0%,',
  '  100% {',
  '    transform: scale(1);',
  '  }',
  '',
  '  50% {',
  '    transform: scale(1.08);',
  '  }',
  '}',
  '',
  '@keyframes checkbox-icon-in {',
  '  from {',
  '    opacity: 0;',
  '    transform: scale(0.75);',
  '  }',
  '',
  '  to {',
  '    opacity: 1;',
  '    transform: scale(1);',
  '  }',
  '}',
  '',
  '@keyframes selector-content-fade-in {',
  '  from {',
  '    opacity: 0;',
  '  }',
  '',
  '  to {',
  '    opacity: 1;',
  '  }',
  '}',
  '',
  '@keyframes selector-content-fade-out {',
  '  from {',
  '    opacity: 1;',
  '  }',
  '',
  '  to {',
  '    opacity: 0;',
  '  }',
  '}',
  '',
  '@keyframes selector-panel-enter {',
  '  from {',
  '    transform: translate3d(var(--selector-enter-x, 0), var(--selector-enter-y, 0), 0) scale(0.95);',
  '  }',
  '',
  '  to {',
  '    transform: translate3d(0, 0, 0) scale(1);',
  '  }',
  '}',
  '',
  '@keyframes selector-panel-exit {',
  '  from {',
  '    transform: scale(1);',
  '  }',
  '',
  '  to {',
  '    transform: scale(0.95);',
  '  }',
  '}'
]

export interface ThemeContractInputs {
  primitiveColors: string[]
  typographyTokens: string[]
}

function dedupe(values: string[]): string[] {
  return [...new Set(values)]
}

export function extractTokenNames(source: string): string[] {
  return dedupe([...source.matchAll(/^\s*--cs-([a-z0-9-]+)\s*:/gm)].map((match) => match[1]))
}

function toPrefixedMappings(tokenNames: readonly string[], targetPrefix: string, sourcePrefix = '--cs-'): string[] {
  return tokenNames.map((tokenName) => `--${targetPrefix}${tokenName}: var(${sourcePrefix}${tokenName});`)
}

function toColorMappings(tokenNames: readonly string[], sourcePrefix = '--'): string[] {
  return tokenNames.map((tokenName) => `--color-${tokenName}: var(${sourcePrefix}${tokenName});`)
}

function toDirectMappings(tokenNames: string[], sourcePrefix = '--cs-'): string[] {
  return tokenNames.map((tokenName) => `--${tokenName}: var(${sourcePrefix}${tokenName});`)
}

function buildSection(title: string, lines: string[]): string {
  if (lines.length === 0) return ''

  const indentedLines = lines.map((line) => (line ? `  ${line}` : '')).join('\n')

  return `  /* ==================== */\n  /* ${title} */\n  /* ==================== */\n${indentedLines}`
}

export function buildThemeContractCss(inputs: ThemeContractInputs): string {
  const sections = [
    buildSection('Compatibility: Primitive Colors', toPrefixedMappings(inputs.primitiveColors, 'color-')),
    buildSection('Canonical Shadcn Colors', toColorMappings(SHADCN_COLOR_TOKENS)),
    buildSection('Cherry Studio Product Colors', toColorMappings(CHERRY_PRODUCT_COLOR_TOKENS)),
    buildSection(
      'Compatibility: Existing Semantic Colors',
      toPrefixedMappings(COMPATIBILITY_SEMANTIC_COLOR_TOKENS, 'color-')
    ),
    buildSection(
      'Compatibility: Existing Status Colors',
      toPrefixedMappings(COMPATIBILITY_STATUS_COLOR_TOKENS, 'color-')
    ),
    buildSection('Spacing', SPACING_COMMENT_LINES),
    buildSection('Radius', RADIUS_LINES),
    buildSection('Typography', toDirectMappings(inputs.typographyTokens)),
    buildSection('Animation', ANIMATION_LINES)
  ]

  return `/**
 * Generated from design tokens.
 *
 * ⚠️ DO NOT EDIT DIRECTLY!
 * This file is generated by \`pnpm theme:build\`.
 * Update \`src/styles/tokens/*\`, \`src/styles/theme-input.css\`,
 * \`src/styles/shadcn.css\`, \`src/styles/product.css\`, or the generator
 * contract to change the source.
 */

/*
 * The token contract loads in the \`theme\` cascade layer, before \`app\`: layered
 * application rules (such as the custom-background-image surface treatment) can
 * intentionally override token definitions, while unlayered user custom CSS keeps
 * winning over both (docs/dev/references/components/ui-semantic-contract.md).
 */
@import './contract.css' layer(theme);

@theme inline {
${sections.filter(Boolean).join('\n\n')}
}

@layer base {
  * {
    @apply border-border outline-ring/40;
  }

  /* At 40% the halo fades into the dark background; at 70% the default theme color's halo reaches 3:1 on dark pages. */
  .dark * {
    @apply outline-ring/70;
  }

  :focus-visible {
    @apply outline-3 outline-offset-0;
  }

  body {
    @apply bg-background text-foreground;
  }
}
`
}

export async function loadThemeContractInputs(stylesDir = STYLES_DIR): Promise<ThemeContractInputs> {
  const tokensDir = path.join(stylesDir, 'tokens')
  const [primitiveColorsSource, typographySource] = await Promise.all([
    fs.readFile(path.join(tokensDir, 'colors/primitive.css'), 'utf8'),
    fs.readFile(path.join(tokensDir, 'typography.css'), 'utf8')
  ])

  return {
    primitiveColors: extractTokenNames(primitiveColorsSource),
    typographyTokens: extractTokenNames(typographySource)
  }
}

export async function writeThemeContractCss(outputPath = THEME_OUTPUT_PATH, stylesDir = STYLES_DIR): Promise<void> {
  const inputs = await loadThemeContractInputs(stylesDir)
  const css = buildThemeContractCss(inputs)
  await fs.writeFile(outputPath, css, 'utf8')
}

/**
 * Flattened, Tailwind-free build of `contract.css` for out-of-process consumers
 * (mini apps). Serving the file with its relative @imports intact would make the
 * package's internal layout an external contract.
 */
export async function buildFlatContractCss(stylesDir = STYLES_DIR): Promise<string> {
  const inline = async (file: string, seen: Set<string>): Promise<string> => {
    const abs = path.resolve(stylesDir, file)
    if (seen.has(abs)) return ''
    seen.add(abs)
    const raw = await fs.readFile(abs, 'utf8')
    const parts: string[] = []
    let last = 0
    for (const m of raw.matchAll(IMPORT_RE)) {
      parts.push(raw.slice(last, m.index))
      parts.push(await inline(path.join(path.dirname(file), m[1]), seen))
      last = (m.index ?? 0) + m[0].length
    }
    parts.push(raw.slice(last))
    return parts.join('')
  }
  return mirrorDarkBlocks(await inline('contract.css', new Set()))
}

/** Nothing in a mini app document adds `.dark`; only `prefers-color-scheme` can switch a guest. */
function mirrorDarkBlocks(css: string): string {
  return css.replace(DARK_BLOCK_RE, (block, body: string) => {
    const indented = body.replace(/^(?=.)/gm, '  ')
    return `${block}\n@media (prefers-color-scheme: dark) {\n  :root {\n${indented}  }\n}\n`
  })
}

async function main() {
  await writeThemeContractCss()
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  void main()
}
