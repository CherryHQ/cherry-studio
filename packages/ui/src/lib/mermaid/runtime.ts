import type * as Merman from '@mermanjs/web-render'
import type { HostTextMeasurer } from '@mermanjs/web-render'

import { createCanvasTextMeasurer } from './canvas-text-measurer'
import { ensureFontFaces } from './fonts'
import type { MermaidTheme } from './theme'

type MermanModule = typeof Merman

let runtime: Promise<{ merman: MermanModule; measure: HostTextMeasurer }> | null = null

/** Loads and initializes the Merman WASM runtime once per realm; a failed load is retried on the next call. */
export function loadMermaidRuntime() {
  runtime ??= import('@mermanjs/web-render')
    .then(async (merman) => {
      await merman.initMerman()
      // Canvas measurement works on the page and in a Web Worker alike, so both produce identical layouts.
      return { merman, measure: createCanvasTextMeasurer() }
    })
    .catch((error: unknown) => {
      runtime = null
      throw error
    })
  return runtime
}

/**
 * Merman's `interactive` profile caps layout work low enough to reject a 200-node flowchart. Render off the
 * main thread and let the host stop a worker that overruns its deadline instead of refusing those diagrams.
 */
const LAYOUT_WORK_LIMIT = 400_000_000

export interface RenderMermaidOptions {
  theme: MermaidTheme
  /** Unique within the document that will host the SVG. */
  diagramId?: string
}

/** Renders Mermaid source to an SVG string styled by `theme`; throws an Error with Merman's message on invalid source. */
export async function renderMermaidSvg(source: string, { theme, diagramId }: RenderMermaidOptions): Promise<string> {
  const fontSet = typeof document === 'undefined' ? (self as unknown as { fonts: FontFaceSet }).fonts : document.fonts
  const [{ merman, measure }] = await Promise.all([loadMermaidRuntime(), ensureFontFaces(theme.fontFaces, fontSet)])
  const { roles, seriesPalette } = theme
  const seriesColors = Object.fromEntries(
    seriesPalette.flatMap((color, index) => [
      [`cScale${index}`, color],
      [`pie${index + 1}`, color]
    ])
  )
  try {
    const svg = merman.renderSvgWithTextMeasurer(source, measure, {
      site_config: {
        theme: 'base',
        fontFamily: theme.fontFamily,
        themeVariables: {
          darkMode: theme.appearance === 'dark',
          fontSize: theme.fontSize,
          dropShadow: 'none',
          background: roles.canvas,
          primaryColor: roles.surface,
          primaryTextColor: roles.text,
          primaryBorderColor: roles.border,
          mainBkg: roles.surface,
          nodeTextColor: roles.text,
          nodeBorder: roles.border,
          secondaryColor: roles['surface-alt'],
          secondaryTextColor: roles['subtle-text'],
          textColor: roles.text,
          lineColor: roles.line,
          edgeLabelBackground: roles['edge-label-background'],
          clusterBkg: roles['cluster-background'],
          clusterBorder: roles['cluster-border'],
          noteBkgColor: roles['note-background'],
          noteBorderColor: roles['note-border'],
          noteTextColor: roles.text,
          actorBkg: roles['surface-alt'],
          actorTextColor: roles.text,
          actorBorder: roles.border,
          signalColor: roles.line,
          signalTextColor: roles.text,
          ...seriesColors,
          xyChart: { plotColorPalette: seriesPalette.join(',') }
        }
      },
      svg: { diagram_id: diagramId, root_background_color: 'transparent' },
      resources: { profile: 'interactive', limits: { max_layout_work_units: LAYOUT_WORK_LIMIT } }
    })
    // Sequence actors can still reference a named drop-shadow filter.
    return svg.replace(/ filter="url\(#[^")]*drop-shadow[^")]*\)"/g, '')
  } catch (error) {
    throw toError(error)
  }
}

function toError(error: unknown): Error {
  if (error instanceof Error) return error
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') {
    return new Error(error.message)
  }
  return new Error(String(error))
}
