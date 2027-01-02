import { renderSvg } from '@plantuml/mcp-js/engine.js'
import { instance } from '@viz-js/viz'

import { splitPlantUmlPageSources } from '../utils/plantUmlPages'
import { registerPlantUmlOpeniconic } from './plantUmlOpeniconic'
import { loadPlantUmlStdlib } from './plantUmlStdlib'

export type PlantUmlRenderResponse = { svgs: string[] } | { error: string; line?: number }

type PlantUmlEngineResult =
  | { valid: true; svg: string }
  | { valid: false; errorMessage: string; errorLineNumber?: number }

// PlantUML looks up Viz.js and resource loaders in its worker realm; serve bundled libraries
// (C4) and fail the rest immediately so TeaVM does not access `document` and wedge subsequent renders.
Object.assign(globalThis, {
  Viz: { instance },
  PLANTUML_STDLIB_LOADER: (name: string, ok: () => void, fail: (message?: string) => void) => {
    if (loadPlantUmlStdlib(name)) return ok()
    fail(`Unbundled PlantUML resource: ${name}`)
  }
})

// Built-in icons (`<&name>`) must not trigger the engine's lazy `openiconic.js`
// script-tag fetch, which fails in this worker (no `document`, offline).
registerPlantUmlOpeniconic()

self.onmessage = async ({ data: source }: MessageEvent<string>) => {
  let response: PlantUmlRenderResponse
  try {
    // PlantUML renders only the first page of a multi-page (`newpage`) diagram,
    // so each page is rendered separately.
    const pages = splitPlantUmlPageSources(source)
    const svgs: string[] = []
    for (const page of pages) {
      const json = await new Promise<string>((resolve) => renderSvg(page.source, resolve))
      const result: PlantUmlEngineResult = JSON.parse(json)
      if (!result.valid) {
        const line =
          result.errorLineNumber !== undefined
            ? (page.lineNumbers[result.errorLineNumber - 1] ?? result.errorLineNumber)
            : undefined
        response = { error: result.errorMessage, line }
        self.postMessage(response)
        return
      }
      svgs.push(result.svg)
    }
    response = { svgs }
  } catch (error) {
    response = { error: error instanceof Error ? error.message : String(error) }
  }
  self.postMessage(response)
}
