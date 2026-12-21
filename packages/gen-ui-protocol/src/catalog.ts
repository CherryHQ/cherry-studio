import * as z from 'zod'

const gap = z.enum(['none', 'xs', 'sm', 'md', 'lg'])
const options = z.array(z.string()).min(1)
const textTone = z.enum(['default', 'muted', 'info', 'success', 'warning', 'error'])
const field = {
  name: z
    .string()
    .min(1)
    .describe(
      'Field name; a Button message references the value as {name}. Declared in state, the field edits that value.'
    ),
  label: z.string().optional(),
  required: z.boolean().optional()
}

/** Icon names describe meaning rather than a glyph, so each reader may draw them with its own icon set. */
export const GEN_UI_ICON_NAMES = [
  'success',
  'warning',
  'error',
  'info',
  'help',
  'check',
  'cross',
  'plus',
  'minus',
  'star',
  'heart',
  'flag',
  'bookmark',
  'bell',
  'arrow-up',
  'arrow-down',
  'arrow-left',
  'arrow-right',
  'trend-up',
  'trend-down',
  'calendar',
  'clock',
  'location',
  'globe',
  'home',
  'flight',
  'car',
  'train',
  'hotel',
  'food',
  'person',
  'people',
  'mail',
  'phone',
  'chat',
  'money',
  'cart',
  'tag',
  'gift',
  'file',
  'folder',
  'image',
  'link',
  'code',
  'book',
  'search',
  'settings',
  'lock',
  'sun',
  'moon',
  'cloud',
  'rain',
  'snow',
  'wind',
  'temperature',
  'idea',
  'lightning',
  'trophy',
  'target'
] as const
export type GenUiIconName = (typeof GEN_UI_ICON_NAMES)[number]

export type GenUiGroup = 'layout' | 'display' | 'input'

export interface GenUiComponentDefinition {
  group: GenUiGroup
  /** Containers list child element IDs in `children`; leaves have none. */
  container: boolean
  description: string
  /** `.default()` marks a token's default value; the tool schema leaves it optional. */
  props: z.ZodObject
  /** Required props whose absence a reader tolerates by degrading the component instead of skipping it. */
  degradesWithout?: readonly string[]
}

/**
 * Every component a stored UI may contain. Props expose design tokens only, never colors, CSS or class
 * names. The catalog only grows: a new prop is optional and its default reproduces the old behavior.
 *
 * Models write props in this order and readers draw them as they arrive, so the tokens that decide how
 * a component looks come before its content.
 */
export const genUiCatalog = {
  Stack: {
    group: 'layout',
    container: true,
    description: 'Lays out children in a row or column.',
    props: z.strictObject({
      direction: z.enum(['vertical', 'horizontal']).default('vertical'),
      gap: gap.default('md'),
      align: z.enum(['start', 'center', 'end', 'stretch']).optional(),
      justify: z.enum(['start', 'center', 'end', 'between']).optional(),
      wrap: z.boolean().optional()
    })
  },
  Grid: {
    group: 'layout',
    container: true,
    description: 'Equal-width grid; children flow into the given number of columns.',
    props: z.strictObject({
      columns: z.number().int().min(1).max(4),
      gap: gap.default('md')
    })
  },
  Card: {
    group: 'layout',
    container: true,
    description:
      'Bordered neutral surface grouping related content, with an optional title and description. ' +
      'To call out a notice, tip or warning, use Alert instead.',
    props: z.strictObject({
      padding: z.enum(['sm', 'md', 'lg']).default('md'),
      title: z.string().optional(),
      description: z.string().optional()
    })
  },
  Tabs: {
    group: 'layout',
    container: true,
    description: 'Tabbed panels. Its children must be Tab elements, one per panel.',
    props: z.strictObject({})
  },
  Tab: {
    group: 'layout',
    container: true,
    description: 'One panel of a Tabs: the label shows on the tab, the children are the panel content.',
    props: z.strictObject({
      label: z.string()
    })
  },
  Text: {
    group: 'display',
    container: false,
    description: 'A run of text.',
    props: z.strictObject({
      variant: z.enum(['title', 'heading', 'body', 'caption', 'code']).default('body'),
      tone: textTone.default('default'),
      weight: z.enum(['regular', 'medium', 'semibold', 'bold']).optional(),
      align: z.enum(['start', 'center', 'end']).optional(),
      text: z.string()
    })
  },
  Icon: {
    group: 'display',
    container: false,
    description:
      'A decorative symbol named by its meaning. Screen readers skip it, so say in text anything it means. ' +
      'To show one beside text, put both in a horizontal Stack with align center.',
    props: z.strictObject({
      name: z.enum(GEN_UI_ICON_NAMES),
      size: z.enum(['sm', 'md', 'lg']).default('md'),
      tone: textTone.default('default')
    })
  },
  Image: {
    group: 'display',
    container: false,
    description:
      'A picture, as one part of a larger UI, such as at the top of a Card; a single picture on its own belongs in ' +
      'Markdown. To show one beside text, put both in a horizontal Stack and set size to thumbnail.',
    props: z.strictObject({
      // Described before the default, because the tool schema keeps only what is inside it.
      aspect: z
        .enum(['auto', 'square', 'landscape'])
        .describe('auto keeps the original shape; the others crop to one shape, so pictures in a Grid line up.')
        .default('auto'),
      size: z.enum(['thumbnail', 'full']).default('full'),
      src: z
        .string()
        .describe(
          'An http(s) URL, or in an Agent session the path of an image file. Use only an address that the user ' +
            'or a tool result gave you; never guess one.'
        ),
      alt: z.string().describe('What the picture shows. It is read aloud, and shown when the picture cannot load.')
    })
  },
  Metric: {
    group: 'display',
    container: false,
    description:
      'A key number with its label and an optional change. The change shows green for an upward trend and ' +
      'red for a downward one; set tone to color it by meaning instead, for example error for a rising cost.',
    props: z.strictObject({
      label: z.string(),
      value: z.string(),
      delta: z.string().optional(),
      trend: z.enum(['up', 'down', 'flat']).optional(),
      tone: z.enum(['neutral', 'success', 'warning', 'error']).optional()
    })
  },
  Badge: {
    group: 'display',
    container: false,
    description: 'Short status label.',
    props: z.strictObject({
      label: z.string(),
      tone: z.enum(['neutral', 'info', 'success', 'warning', 'error']).default('neutral')
    })
  },
  Progress: {
    group: 'display',
    container: false,
    description: 'Progress bar from 0 to 100.',
    props: z.strictObject({
      value: z.number().min(0).max(100),
      label: z.string().optional()
    })
  },
  Alert: {
    group: 'display',
    container: false,
    description: 'Callout for a notice, tip, warning or error.',
    props: z.strictObject({
      tone: z.enum(['info', 'success', 'warning', 'error']).default('info'),
      title: z.string().optional(),
      text: z.string()
    })
  },
  Table: {
    group: 'display',
    container: false,
    description: 'Data table. Each row maps column keys to cell values.',
    props: z.strictObject({
      columns: z
        .array(z.strictObject({ key: z.string(), label: z.string(), align: z.enum(['start', 'end']).optional() }))
        .min(1),
      rows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()])))
    })
  },
  List: {
    group: 'display',
    container: false,
    description: 'Bulleted or numbered list of short items.',
    props: z.strictObject({
      ordered: z.boolean().optional(),
      items: z.array(z.string()).min(1)
    })
  },
  Divider: {
    group: 'display',
    container: false,
    description: 'Horizontal separator.',
    props: z.strictObject({})
  },
  Chart: {
    group: 'display',
    container: false,
    description:
      'Bar, line or pie chart. For bar/line give categories and one or more series with one value per category; ' +
      'for pie give categories and a single series.',
    props: z.strictObject({
      type: z.enum(['bar', 'line', 'pie']),
      height: z.enum(['sm', 'md', 'lg']).default('md'),
      stacked: z.boolean().optional(),
      horizontal: z.boolean().optional(),
      title: z.string().optional(),
      categories: z.array(z.string()).min(1),
      series: z.array(z.strictObject({ name: z.string(), values: z.array(z.number()) })).min(1)
    })
  },
  Input: {
    group: 'input',
    container: false,
    description: 'Text field. Set multiline for longer answers.',
    props: z.strictObject({
      multiline: z.boolean().optional(),
      ...field,
      placeholder: z.string().optional(),
      defaultValue: z.string().optional()
    })
  },
  Select: {
    group: 'input',
    container: false,
    description: 'Dropdown to pick one option.',
    props: z.strictObject({
      ...field,
      options,
      placeholder: z.string().optional(),
      defaultValue: z.string().optional()
    })
  },
  RadioGroup: {
    group: 'input',
    container: false,
    description: 'Visible list of options; pick one.',
    props: z.strictObject({
      ...field,
      direction: z.enum(['vertical', 'horizontal']).default('vertical'),
      options,
      defaultValue: z.string().optional()
    })
  },
  CheckboxGroup: {
    group: 'input',
    container: false,
    description: 'Visible list of options; pick any number. The value is the picked options joined by commas.',
    props: z.strictObject({ ...field, options, defaultValue: z.array(z.string()).optional() })
  },
  Slider: {
    group: 'input',
    container: false,
    description:
      'Pick a number by dragging. Declare its name in state so text and numbers recompute as the user drags.',
    props: z.strictObject({
      ...field,
      min: z.number(),
      max: z.number(),
      step: z.number().optional(),
      defaultValue: z.number().optional()
    })
  },
  Button: {
    group: 'input',
    container: false,
    description:
      'With `set`, clicking updates state in place: each state name gets its expression, all computed from the ' +
      'state before the click, such as {"step": "step + 1"}. With `message`, clicking sends it as a chat ' +
      "message from the user, with each {name} replaced by that field's value. The click may come several turns " +
      'later, so the message must make sense on its own: name what is chosen or asked instead of writing just ' +
      "'this one' or 'confirm'. Disabled until every required field is filled.",
    props: z.strictObject({
      label: z.string(),
      set: z.record(z.string(), z.string()).optional(),
      message: z.string().min(1).optional(),
      variant: z.enum(['primary', 'secondary', 'outline']).default('primary')
    }),
    // A Button from a newer catalog may carry an action this reader does not know; it renders disabled.
    degradesWithout: ['message']
  }
} as const satisfies Record<string, GenUiComponentDefinition>

export type GenUiCatalog = typeof genUiCatalog
export type GenUiComponentName = keyof GenUiCatalog

export const GEN_UI_FIELD_TYPES = ['Input', 'Select', 'RadioGroup', 'CheckboxGroup', 'Slider'] as const
export type GenUiFieldType = (typeof GEN_UI_FIELD_TYPES)[number]

type DegradedKeys<D> = D extends { degradesWithout: readonly (infer K extends string)[] } ? K : never
type Loosen<P, K extends PropertyKey> = [K] extends [never] ? P : Omit<P, K> & Partial<Pick<P, K & keyof P>>

/** Props as a reader sees them: defaults filled in, and degradable props possibly absent. */
export type GenUiProps<T extends GenUiComponentName> = Loosen<
  z.output<GenUiCatalog[T]['props']>,
  DegradedKeys<GenUiCatalog[T]>
>

/** Props as the model writes them and the conversation stores them. */
export type GenUiInputProps<T extends GenUiComponentName> = z.input<GenUiCatalog[T]['props']>
