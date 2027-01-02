import { GEN_UI_FIELD_TYPES, type GenUiFieldType, isButtonContent } from './catalog'
import { genUiPlaceholders } from './form'
import { genUiImageSource } from './image'
import { type GenUiInput, type GenUiInputElement, MAX_DEPTH } from './schema'

const quoted = (values: readonly string[]) => values.map((value) => `"${value}"`).join(', ')

function isField(element: GenUiInputElement): element is Extract<GenUiInputElement, { type: GenUiFieldType }> {
  return (GEN_UI_FIELD_TYPES as readonly string[]).includes(element.type)
}

const compositionErrors = {
  row: 'A TableRow must belong to a Table and have exactly one child per column.',
  table: 'A Table accepts only TableRow children and needs distinct column keys.',
  filter: 'A filter needs a Select or RadioGroup outside the filtered table and a matching column key.',
  buttonContent: 'Use only Text, Icon and Badge inside a Button, optionally grouped by auto-height Stack or Grid.',
  menu: 'A Menu accepts only direct Button children with nonempty labels.',
  chatButton: 'Use a message on each chat Button. Only plugin hosts can bind an actionRef.',
  data: 'Supply a scalar of the declared sort or filter type for each referenced column, or null.',
  depth: `Nest elements at most ${MAX_DEPTH} levels deep.`
}

export type GenUiIssue =
  | { code: 'invalid_composition'; id: string; reason: keyof typeof compositionErrors }
  | { code: 'duplicate_element_id'; id: string }
  | { code: 'missing_child'; id: string; childId: string }
  | { code: 'duplicate_child'; childId: string }
  | { code: 'tabs_invalid_child'; id: string; childId: string }
  | { code: 'duplicate_field_name'; name: string }
  | { code: 'tab_outside_tabs'; id: string }
  | { code: 'button_missing_field'; id: string; fieldName: string }
  | { code: 'image_invalid_source'; id: string }
  | { code: 'field_default_outside_options'; name: string; invalidDefaults: string[]; options: string[] }
  | { code: 'pie_multiple_series'; id: string; count: number }
  | { code: 'chart_series_length_mismatch'; id: string; seriesName: string; valueCount: number; categoryCount: number }
  | { code: 'pie_negative_value'; id: string; seriesName: string; value: number; category?: string }
  | { code: 'element_cycle'; id: string }
  | { code: 'image_file_path_unsupported'; id: string }

/** Structural problems the input schema cannot express, in model feedback order. */
export function collectGenUiIssues(
  { elements }: GenUiInput,
  options?: { localImages?: boolean; actionRefs?: boolean }
): GenUiIssue[] {
  const issues: GenUiIssue[] = []
  const byId = new Map<string, GenUiInputElement>()
  for (const element of elements) {
    if (byId.has(element.id)) issues.push({ code: 'duplicate_element_id', id: element.id })
    else byId.set(element.id, element)
  }

  const parents = new Map<string, string>()
  const fields = new Map<string, GenUiFieldType>()
  for (const element of elements) {
    for (const child of 'children' in element ? (element.children ?? []) : []) {
      const target = byId.get(child)
      if (!target) {
        issues.push({ code: 'missing_child', id: element.id, childId: child })
        continue
      }
      if (parents.has(child)) issues.push({ code: 'duplicate_child', childId: child })
      else parents.set(child, element.id)
      if (element.type === 'Menu' && (target.type !== 'Button' || !target.props.label.trim()))
        issues.push({ code: 'invalid_composition', id: element.id, reason: 'menu' })
      if (element.type === 'Tabs' && target.type !== 'Tab')
        issues.push({ code: 'tabs_invalid_child', id: element.id, childId: child })
    }
    if (!isField(element)) continue
    if (fields.has(element.props.name)) issues.push({ code: 'duplicate_field_name', name: element.props.name })
    fields.set(element.props.name, element.type)
  }

  const inCycle = new Set<string>()
  for (const element of elements) {
    const parent = byId.get(parents.get(element.id) ?? '')
    if (
      element.type === 'TableRow' &&
      (parent?.type !== 'Table' || element.children?.length !== parent.props.columns.length)
    ) {
      issues.push({ code: 'invalid_composition', id: element.id, reason: 'row' })
    }
    if (element.type === 'Table') {
      const { columns, filter, rows } = element.props
      const keys = new Set(columns.map((column) => column.key))
      const children = element.children?.map((child) => byId.get(child)) ?? []
      if (keys.size !== columns.length || children.some((child) => child && child.type !== 'TableRow')) {
        issues.push({ code: 'invalid_composition', id: element.id, reason: 'table' })
      }
      const field = filter && fields.get(filter.field)
      if (filter && (!keys.has(filter.key) || (field !== 'RadioGroup' && field !== 'Select'))) {
        issues.push({ code: 'invalid_composition', id: element.id, reason: 'filter' })
      }
      const data = rows ?? children.map((row) => (row?.type === 'TableRow' ? row.props.data : undefined))
      const typed = columns.filter((column) => column.sort || column.key === filter?.key)
      if (
        typed.some(({ key, sort }) =>
          data.some((row) => {
            const value = row && Object.hasOwn(row, key) ? row[key] : undefined
            return value !== null && (sort === 'number' ? typeof value !== 'number' : typeof value !== 'string')
          })
        )
      )
        issues.push({ code: 'invalid_composition', id: element.id, reason: 'data' })
    }
    if (element.type === 'Tab' && parent?.type !== 'Tabs') {
      issues.push({ code: 'tab_outside_tabs', id: element.id })
    }
    if (element.type === 'Button' && options?.actionRefs === false && element.props.actionRef !== undefined) {
      issues.push({ code: 'invalid_composition', id: element.id, reason: 'chatButton' })
    }
    if (element.type === 'Button' && element.props.message) {
      for (const name of genUiPlaceholders(element.props.message)) {
        if (!fields.has(name)) issues.push({ code: 'button_missing_field', id: element.id, fieldName: name })
      }
    }
    if (element.type === 'Image' && !genUiImageSource(element.props.src)) {
      issues.push({ code: 'image_invalid_source', id: element.id })
    }
    // A default outside the options shows nothing selected, yet a Button would send it.
    if ('options' in element.props && element.props.defaultValue !== undefined) {
      const { name, options, defaultValue } = element.props
      const outside = [defaultValue].flat().filter((value) => !options.includes(value))
      if (outside.length > 0) {
        issues.push({ code: 'field_default_outside_options', name, invalidDefaults: outside, options })
      }
    }
    if (element.type === 'Chart') {
      const { type, categories, series } = element.props
      if (type === 'pie' && series.length > 1) {
        issues.push({ code: 'pie_multiple_series', id: element.id, count: series.length })
      }
      for (const { name, values } of series) {
        if (values.length !== categories.length) {
          issues.push({
            code: 'chart_series_length_mismatch',
            id: element.id,
            seriesName: name,
            valueCount: values.length,
            categoryCount: categories.length
          })
        }
        // ECharts leaves out a negative slice, so the pie would show only the positive categories.
        const negative = type === 'pie' ? values.findIndex((value) => value < 0) : -1
        if (negative >= 0) {
          const category = categories[negative]
          issues.push({
            code: 'pie_negative_value',
            id: element.id,
            seriesName: name,
            value: values[negative],
            category
          })
        }
      }
    }
    const ancestors = new Set<string>()
    let id = parents.get(element.id)
    while (id !== undefined && id !== element.id && !ancestors.has(id)) {
      ancestors.add(id)
      const ancestor = byId.get(id)
      if (ancestor?.type === 'Button' && !isButtonContent(element))
        issues.push({ code: 'invalid_composition', id, reason: 'buttonContent' })
      if (ancestor?.type === 'Table' && isField(element) && ancestor.props.filter?.field === element.props.name) {
        issues.push({ code: 'invalid_composition', id, reason: 'filter' })
      }
      if (ancestors.size >= MAX_DEPTH) {
        issues.push({ code: 'invalid_composition', id: element.id, reason: 'depth' })
        break
      }
      id = parents.get(id)
    }
    if (id === element.id && !inCycle.has(id)) {
      for (const member of ancestors) inCycle.add(member)
      issues.push({ code: 'element_cycle', id: element.id })
    }
  }
  if (options?.localImages === false) {
    for (const element of elements) {
      if (element.type === 'Image' && genUiImageSource(element.props.src)?.kind === 'file') {
        issues.push({ code: 'image_file_path_unsupported', id: element.id })
      }
    }
  }
  return issues
}

export function formatGenUiIssue(issue: GenUiIssue): string {
  switch (issue.code) {
    case 'invalid_composition':
      return `Element "${issue.id}". ${compositionErrors[issue.reason]}`
    case 'duplicate_element_id':
      return `Duplicate element ID "${issue.id}".`
    case 'missing_child':
      return `Element "${issue.id}" lists missing child "${issue.childId}".`
    case 'duplicate_child':
      return `Element "${issue.childId}" is listed as a child more than once.`
    case 'tabs_invalid_child':
      return `Tabs "${issue.id}" child "${issue.childId}" must be a Tab.`
    case 'duplicate_field_name':
      return `Duplicate field name "${issue.name}".`
    case 'tab_outside_tabs':
      return `Tab "${issue.id}" must be a child of a Tabs.`
    case 'button_missing_field':
      return `Button "${issue.id}" message references missing field {${issue.fieldName}}.`
    case 'image_invalid_source':
      return `Image "${issue.id}" src must be an http(s) URL or the path of a local image file.`
    case 'field_default_outside_options': {
      const subject =
        issue.invalidDefaults.length > 1
          ? `defaults ${quoted(issue.invalidDefaults)} are not among its options`
          : `default ${quoted(issue.invalidDefaults)} is not one of its options`
      return `Field "${issue.name}" ${subject}: ${quoted(issue.options)}. Use one of them or leave the default out.`
    }
    case 'pie_multiple_series':
      return `Chart "${issue.id}" is a pie, which takes a single series; it has ${issue.count}.`
    case 'chart_series_length_mismatch':
      return `Chart "${issue.id}" series "${issue.seriesName}" has ${issue.valueCount} values for ${issue.categoryCount} categories; give one value per category.`
    case 'pie_negative_value':
      return `Chart "${issue.id}" is a pie with a negative value in series "${issue.seriesName}" (${issue.value}${issue.category === undefined ? '' : ` for "${issue.category}"`}). A pie shows parts of a positive total; use a bar chart for values below zero.`
    case 'element_cycle':
      return `Element "${issue.id}" is nested inside itself.`
    case 'image_file_path_unsupported':
      return `Image "${issue.id}" src is a file path, which this conversation cannot show; use an http(s) URL or leave the Image out.`
  }
}
