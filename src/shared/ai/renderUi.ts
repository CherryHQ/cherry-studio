import * as z from 'zod'

export const RENDER_UI_TOOL_NAME = 'render_ui'

const tone = z.enum(['neutral', 'info', 'success', 'warning', 'error'])
const gap = z.enum(['none', 'xs', 'sm', 'md', 'lg'])
const field = {
  name: z.string().min(1).describe('Field name; a Button message references the value as {name}.'),
  label: z.string().optional(),
  required: z.boolean().optional()
}
const options = z.array(z.string()).min(1)

/** Component catalog: props expose design tokens only, never raw colors or CSS. */
export const renderUiComponents = {
  Stack: {
    container: true,
    description: 'Lays out children in a row or column.',
    props: z.object({
      direction: z.enum(['vertical', 'horizontal']).optional(),
      gap: gap.optional(),
      align: z.enum(['start', 'center', 'end', 'stretch']).optional(),
      justify: z.enum(['start', 'center', 'end', 'between']).optional(),
      wrap: z.boolean().optional()
    })
  },
  Grid: {
    container: true,
    description: 'Equal-width grid; children flow into the given number of columns.',
    props: z.object({
      columns: z.number().int().min(1).max(4),
      gap: gap.optional()
    })
  },
  Card: {
    container: true,
    description:
      'Bordered neutral surface grouping related content, with an optional title and description. ' +
      'To call out a notice, tip or warning, use Alert instead.',
    props: z.object({
      title: z.string().optional(),
      description: z.string().optional(),
      padding: z.enum(['sm', 'md', 'lg']).optional()
    })
  },
  Tabs: {
    container: true,
    description: 'Tabbed panels. Its children must be Tab elements, one per panel.',
    props: z.object({})
  },
  Tab: {
    container: true,
    description: 'One panel of a Tabs: the label shows on the tab, the children are the panel content.',
    props: z.object({
      label: z.string()
    })
  },
  Text: {
    container: false,
    description: 'A run of text.',
    props: z.object({
      text: z.string(),
      variant: z.enum(['title', 'heading', 'body', 'caption', 'code']).optional(),
      tone: z.enum(['default', 'muted', 'info', 'success', 'warning', 'error']).optional(),
      weight: z.enum(['regular', 'medium', 'semibold', 'bold']).optional(),
      align: z.enum(['start', 'center', 'end']).optional()
    })
  },
  Metric: {
    container: false,
    description: 'A key number with its label and optional change indicator.',
    props: z.object({
      label: z.string(),
      value: z.string(),
      delta: z.string().optional(),
      trend: z.enum(['up', 'down', 'flat']).optional()
    })
  },
  Badge: {
    container: false,
    description: 'Short status label.',
    props: z.object({
      label: z.string(),
      tone: tone.optional()
    })
  },
  Progress: {
    container: false,
    description: 'Progress bar from 0 to 100.',
    props: z.object({
      value: z.number().min(0).max(100),
      label: z.string().optional()
    })
  },
  Alert: {
    container: false,
    description: 'Callout for a notice, tip, warning or error.',
    props: z.object({
      title: z.string().optional(),
      text: z.string(),
      tone: z.enum(['info', 'success', 'warning', 'error']).optional()
    })
  },
  Table: {
    container: false,
    description: 'Data table. Each row maps column keys to cell values.',
    props: z.object({
      columns: z
        .array(z.object({ key: z.string(), label: z.string(), align: z.enum(['start', 'end']).optional() }))
        .min(1),
      rows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()])))
    })
  },
  List: {
    container: false,
    description: 'Bulleted or numbered list of short items.',
    props: z.object({
      items: z.array(z.string()).min(1),
      ordered: z.boolean().optional()
    })
  },
  Divider: {
    container: false,
    description: 'Horizontal separator.',
    props: z.object({})
  },
  Chart: {
    container: false,
    description:
      'Bar, line or pie chart. For bar/line give categories and one or more series with one value per category; ' +
      'for pie give categories and a single series.',
    props: z.object({
      type: z.enum(['bar', 'line', 'pie']),
      title: z.string().optional(),
      categories: z.array(z.string()).min(1),
      series: z.array(z.object({ name: z.string(), values: z.array(z.number()) })).min(1),
      height: z.enum(['sm', 'md', 'lg']).optional(),
      stacked: z.boolean().optional(),
      horizontal: z.boolean().optional()
    })
  },
  Input: {
    container: false,
    description: 'Text field. Set multiline for longer answers.',
    props: z.object({
      ...field,
      placeholder: z.string().optional(),
      multiline: z.boolean().optional(),
      defaultValue: z.string().optional()
    })
  },
  Select: {
    container: false,
    description: 'Dropdown to pick one option.',
    props: z.object({ ...field, options, placeholder: z.string().optional(), defaultValue: z.string().optional() })
  },
  RadioGroup: {
    container: false,
    description: 'Visible list of options; pick one.',
    props: z.object({
      ...field,
      options,
      direction: z.enum(['vertical', 'horizontal']).optional(),
      defaultValue: z.string().optional()
    })
  },
  CheckboxGroup: {
    container: false,
    description: 'Visible list of options; pick any number. The value is the picked options joined by commas.',
    props: z.object({ ...field, options, defaultValue: z.array(z.string()).optional() })
  },
  Button: {
    container: false,
    description:
      "Clicking sends `message` as a chat message from the user, with each {name} replaced by that field's value. " +
      'The click may come several turns later, so the message must make sense on its own: name what is chosen ' +
      "or asked instead of writing just 'this one' or 'confirm'. Disabled until every required field is filled.",
    props: z.object({
      label: z.string(),
      message: z.string().min(1),
      variant: z.enum(['primary', 'secondary', 'outline']).optional()
    })
  }
} as const

export const RENDER_UI_FIELD_TYPES = ['Input', 'Select', 'RadioGroup', 'CheckboxGroup'] as const

export type RenderUiComponentName = keyof typeof renderUiComponents

function elementSchema<T extends RenderUiComponentName, P extends z.ZodObject>(
  type: T,
  component: { container: boolean; description: string; props: P }
) {
  const base = { id: z.string().min(1), type: z.literal(type), props: component.props }
  const shape = component.container
    ? { ...base, children: z.array(z.string()).optional().describe('Ids of child elements, in display order.') }
    : base
  return z.object(shape).describe(`${type}: ${component.description}`)
}

export const renderUiElementSchema = z.discriminatedUnion('type', [
  elementSchema('Stack', renderUiComponents.Stack),
  elementSchema('Grid', renderUiComponents.Grid),
  elementSchema('Card', renderUiComponents.Card),
  elementSchema('Tabs', renderUiComponents.Tabs),
  elementSchema('Tab', renderUiComponents.Tab),
  elementSchema('Text', renderUiComponents.Text),
  elementSchema('Metric', renderUiComponents.Metric),
  elementSchema('Badge', renderUiComponents.Badge),
  elementSchema('Progress', renderUiComponents.Progress),
  elementSchema('Alert', renderUiComponents.Alert),
  elementSchema('Table', renderUiComponents.Table),
  elementSchema('List', renderUiComponents.List),
  elementSchema('Divider', renderUiComponents.Divider),
  elementSchema('Chart', renderUiComponents.Chart),
  elementSchema('Input', renderUiComponents.Input),
  elementSchema('Select', renderUiComponents.Select),
  elementSchema('RadioGroup', renderUiComponents.RadioGroup),
  elementSchema('CheckboxGroup', renderUiComponents.CheckboxGroup),
  elementSchema('Button', renderUiComponents.Button)
])

export type RenderUiElement = z.infer<typeof renderUiElementSchema>
export type RenderUiField = Extract<RenderUiElement, { type: (typeof RENDER_UI_FIELD_TYPES)[number] }>

export function isRenderUiField(element: RenderUiElement): element is RenderUiField {
  return (RENDER_UI_FIELD_TYPES as readonly string[]).includes(element.type)
}

export const renderUiInputSchema = z.object({
  elements: z
    .array(renderUiElementSchema)
    .min(1)
    .describe(
      'Flat list of UI elements. Elements that no other element lists as a child are top-level and stack ' +
        'vertically in order. List every parent before its children, and reference children by id.'
    )
})

export type RenderUiInput = z.infer<typeof renderUiInputSchema>

export const RENDER_UI_DESCRIPTION =
  "Render UI inline in the chat, built from Cherry Studio's design-system components. Use it when content reads " +
  'better as UI than prose: comparisons, dashboards, metrics, tables, charts, status overviews, step-by-step progress. ' +
  'Do not use it for ordinary conversational answers or for code. Styling is limited to the provided tokens ' +
  '(tone, gap, padding, variant, ...); there is no way to set colors or CSS. When you need the user to choose or ' +
  'fill something in, put fields and Buttons in a titled Card: a click sends the Button message as the user, maybe ' +
  'several turns later, so write it in their voice and make it self-contained. After the call, do not repeat ' +
  "the UI's contents in text; add at most a short remark, and if the UI has Buttons, end your turn to wait for " +
  'the click.'

export const RENDER_UI_RENDERED_NOTE =
  'The UI is now visible to the user. Do not repeat its contents in text. If it has Buttons, end your turn: a ' +
  'click arrives as a message from the user, now or later in the conversation.'

/**
 * System-prompt section on drawing UI unasked; the tool description alone rarely gets models to reach for it.
 * `askTool` names the runtime's own question tool, which then takes over asking from fields and Buttons.
 */
export function buildRenderUiGuidance(tool: string, askTool?: string): string {
  const uses = [
    'options compared across several attributes: a Table, or Tabs with one Tab per option',
    'numbers the user should take in at a glance: key metrics, trends, shares, progress',
    'a plan, schedule or status overview made of several parts',
    ...(askTool ? [] : ['choices or details you need from the user before you can go on: fields and Buttons in a Card'])
  ]
  return [
    '## Inline UI',
    `${tool} draws UI from design-system components inside your reply. Use it on your own initiative, without ` +
      'being asked, whenever the answer has structure that UI shows better than prose:',
    ...uses.map((use) => `- ${use}`),
    'Keep to prose for explanations, opinions, short answers and code. With UI, add at most a sentence around it.',
    ...(askTool ? [`To ask the user something, use ${askTool} rather than fields and Buttons in UI.`] : [])
  ].join('\n')
}

const PLACEHOLDER = /\{([^{}]+)\}/g

/** Fills `{name}` placeholders in a Button message; unknown names stay as written. */
export function fillRenderUiMessage(template: string, valueOf: (name: string) => string | undefined): string {
  return template.replace(PLACEHOLDER, (match, name: string) => valueOf(name) ?? match)
}

/** Model-facing note for a structurally invalid UI (duplicate ids, dangling children, misplaced Tabs); undefined when it renders. */
export function findRenderUiIssues(elements: readonly RenderUiElement[]): string | undefined {
  const issues: string[] = []
  const types = new Map<string, RenderUiComponentName>()
  for (const element of elements) {
    if (types.has(element.id)) issues.push(`Duplicate element id "${element.id}".`)
    types.set(element.id, element.type)
  }
  const fields = new Set<string>()
  const tabbed = new Set<string>()
  for (const element of elements) {
    for (const child of 'children' in element ? (element.children ?? []) : []) {
      const childType = types.get(child)
      if (!childType) issues.push(`Element "${element.id}" references missing child "${child}".`)
      else if (element.type === 'Tabs' && childType !== 'Tab')
        issues.push(`Tabs "${element.id}" child "${child}" must be a Tab.`)
      else if (element.type === 'Tabs') tabbed.add(child)
    }
    if (!isRenderUiField(element)) continue
    if (fields.has(element.props.name)) issues.push(`Duplicate field name "${element.props.name}".`)
    fields.add(element.props.name)
  }
  for (const element of elements) {
    if (element.type === 'Tab' && !tabbed.has(element.id)) issues.push(`Tab "${element.id}" must be a child of a Tabs.`)
    if (element.type !== 'Button') continue
    for (const [, name] of element.props.message.matchAll(PLACEHOLDER)) {
      if (!fields.has(name)) issues.push(`Button "${element.id}" message references missing field {${name}}.`)
    }
  }
  if (issues.length === 0) return undefined
  return `Invalid UI:\n- ${issues.join('\n- ')}\nFix these and call ${RENDER_UI_TOOL_NAME} again.`
}
