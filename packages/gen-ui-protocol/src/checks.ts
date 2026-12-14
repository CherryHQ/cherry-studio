import { GEN_UI_FIELD_TYPES, type GenUiFieldType } from './catalog'
import { genUiPlaceholders } from './form'
import { genUiImageSource } from './image'
import { type GenUiInput, type GenUiInputElement, genUiInputSchema } from './schema'

const quoted = (values: readonly string[]) => values.map((value) => `"${value}"`).join(', ')

function isField(element: GenUiInputElement): element is Extract<GenUiInputElement, { type: GenUiFieldType }> {
  return (GEN_UI_FIELD_TYPES as readonly string[]).includes(element.type)
}

// Structural problems the input schema cannot express.
function findIssues({ elements }: GenUiInput): string[] {
  const issues: string[] = []
  const types = new Map<string, string>()
  for (const element of elements) {
    if (types.has(element.id)) issues.push(`Duplicate element ID "${element.id}".`)
    else types.set(element.id, element.type)
  }

  const parents = new Map<string, string>()
  const fields = new Set<string>()
  for (const element of elements) {
    for (const child of 'children' in element ? (element.children ?? []) : []) {
      const childType = types.get(child)
      if (!childType) {
        issues.push(`Element "${element.id}" lists missing child "${child}".`)
        continue
      }
      if (parents.has(child)) issues.push(`Element "${child}" is listed as a child more than once.`)
      else parents.set(child, element.id)
      if (element.type === 'Tabs' && childType !== 'Tab')
        issues.push(`Tabs "${element.id}" child "${child}" must be a Tab.`)
    }
    if (!isField(element)) continue
    if (fields.has(element.props.name)) issues.push(`Duplicate field name "${element.props.name}".`)
    fields.add(element.props.name)
  }

  const inCycle = new Set<string>()
  for (const element of elements) {
    if (element.type === 'Tab' && types.get(parents.get(element.id) ?? '') !== 'Tabs') {
      issues.push(`Tab "${element.id}" must be a child of a Tabs.`)
    }
    if (element.type === 'Button') {
      for (const name of genUiPlaceholders(element.props.message)) {
        if (!fields.has(name)) issues.push(`Button "${element.id}" message references missing field {${name}}.`)
      }
    }
    if (element.type === 'Image' && !genUiImageSource(element.props.src)) {
      issues.push(`Image "${element.id}" src must be an http(s) URL or the path of a local image file.`)
    }
    // A default outside the options shows nothing selected, yet a Button would send it.
    if ('options' in element.props && element.props.defaultValue !== undefined) {
      const { name, options, defaultValue } = element.props
      const outside = [defaultValue].flat().filter((value) => !options.includes(value))
      if (outside.length > 0) {
        const subject =
          outside.length > 1
            ? `defaults ${quoted(outside)} are not among its options`
            : `default ${quoted(outside)} is not one of its options`
        issues.push(`Field "${name}" ${subject}: ${quoted(options)}. Use one of them or leave the default out.`)
      }
    }
    if (element.type === 'Chart') {
      const { type, categories, series } = element.props
      if (type === 'pie' && series.length > 1) {
        issues.push(`Chart "${element.id}" is a pie, which takes a single series; it has ${series.length}.`)
      }
      for (const { name, values } of series) {
        if (values.length !== categories.length) {
          issues.push(
            `Chart "${element.id}" series "${name}" has ${values.length} values for ${categories.length} categories; give one value per category.`
          )
        }
        // ECharts leaves out a negative slice, so the pie would show only the positive categories.
        const negative = type === 'pie' ? values.findIndex((value) => value < 0) : -1
        if (negative >= 0) {
          const category = categories[negative]
          issues.push(
            `Chart "${element.id}" is a pie with a negative value in series "${name}" (${values[negative]}${category === undefined ? '' : ` for "${category}"`}). A pie shows parts of a positive total; use a bar chart for values below zero.`
          )
        }
      }
    }
    const ancestors = new Set<string>()
    let id = parents.get(element.id)
    while (id !== undefined && id !== element.id && !ancestors.has(id)) {
      ancestors.add(id)
      id = parents.get(id)
    }
    if (id === element.id && !inCycle.has(id)) {
      for (const member of ancestors) inCycle.add(member)
      issues.push(`Element "${element.id}" is nested inside itself.`)
    }
  }
  return issues
}

/**
 * Checks a UI as written against the strict schema and the structure every reader expects. Each issue is a
 * sentence the model can act on; an empty list means the UI renders as written.
 * @param options.localImages Whether the conversation can show image files, which only Agent sessions do.
 */
export function checkGenUi(input: unknown, options: { localImages: boolean }): string[] {
  const parsed = genUiInputSchema.safeParse(input)
  if (!parsed.success) {
    return parsed.error.issues.map((issue) =>
      issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message
    )
  }
  const issues = findIssues(parsed.data)
  if (!options.localImages) {
    for (const element of parsed.data.elements) {
      if (element.type === 'Image' && genUiImageSource(element.props.src)?.kind === 'file') {
        issues.push(
          `Image "${element.id}" src is a file path, which this conversation cannot show; use an http(s) URL or leave the Image out.`
        )
      }
    }
  }
  return issues
}
