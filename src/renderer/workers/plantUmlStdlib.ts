// Bundled PlantUML standard libraries for the offline render worker.
//
// The engine asks `PLANTUML_STDLIB_LOADER` for `<name>.min.js` when a diagram uses
// `!include <name/...>` and then reads the lines from `PLANTUML_STDLIB[name][file]`
// (file names lowercased, no extension). Only the C4 set is bundled.
import c4 from './plantumlStdlibC4/C4.puml?raw'
import c4Component from './plantumlStdlibC4/C4_Component.puml?raw'
import c4Container from './plantumlStdlibC4/C4_Container.puml?raw'
import c4Context from './plantumlStdlibC4/C4_Context.puml?raw'
import c4Deployment from './plantumlStdlibC4/C4_Deployment.puml?raw'
import c4Dynamic from './plantumlStdlibC4/C4_Dynamic.puml?raw'
import c4Sequence from './plantumlStdlibC4/C4_Sequence.puml?raw'

// Upstream picks a sibling file with `!if %variable_exists("RELATIVE_INCLUDE") ... !else <https URL> !endif`.
// The engine cannot resolve either branch from inside a stdlib bundle, so point it at the bundled copy.
const C4_SIBLING_INCLUDE = /!if %variable_exists\("RELATIVE_INCLUDE"\)\s*!include \.\/(\w+)\.puml[\s\S]*?!endif/g

// The engine's SVG writer throws on raster sprites (`UImage`), which the default person icon is,
// so any diagram with `Person(...)` would fail to render. Drop that default icon only.
const C4_PERSON_ICON = '!global $defaultPersonSprite = "person"'

// Upstream declares these switches without `$`; the engine then prepends a deprecation banner to every
// diagram. `$NAME` and `NAME` are the same variable, so diagrams that still set `!NAME = 1` keep working.
const C4_UNPREFIXED_SWITCH = /(?<![$\w])(NEW_C4_STYLE|ROUNDED_STYLE|NO_LAY_ROTATE)\b/g

function toStdlibLines(source: string): string[] {
  return source
    .replace(C4_SIBLING_INCLUDE, '!include <C4/$1>')
    .replace(C4_PERSON_ICON, '!global $defaultPersonSprite = ""')
    .split('\n')
    .map((line) => (line.startsWith("'") ? line : line.replace(C4_UNPREFIXED_SWITCH, '$$$1')))
}

const C4_FILES: Record<string, string> = {
  c4,
  c4_component: c4Component,
  c4_container: c4Container,
  c4_context: c4Context,
  c4_deployment: c4Deployment,
  c4_dynamic: c4Dynamic,
  c4_sequence: c4Sequence
}

const BUNDLES: Record<string, () => Record<string, string[]>> = {
  'c4.min.js': () => Object.fromEntries(Object.entries(C4_FILES).map(([file, source]) => [file, toStdlibLines(source)]))
}

declare global {
  // The bundled PlantUML engine worker reads `PLANTUML_STDLIB[name][file]` on the worker global object.
  // eslint-disable-next-line no-var
  var PLANTUML_STDLIB: Record<string, Record<string, string[]>> | undefined
}

/** Registers a bundled library when the engine requests it; returns false for libraries that are not bundled. */
export function loadPlantUmlStdlib(resource: string): boolean {
  const bundle = BUNDLES[resource.toLowerCase()]
  if (!bundle) return false
  const registry = (globalThis.PLANTUML_STDLIB ??= {})
  registry[resource.slice(0, -'.min.js'.length).toLowerCase()] = bundle()
  return true
}
