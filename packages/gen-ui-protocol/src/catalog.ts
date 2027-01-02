import * as z from 'zod'

import { baseIconNames } from './icons'

const gap = z.enum(['none', 'xs', 'sm', 'md', 'lg'])
const width = z.enum(['content', 'fill'])
const alignment = z.enum(['start', 'center', 'end', 'stretch'])
const size = z.enum(['sm', 'md', 'lg'])
const item = {
  grow: z.boolean().optional(),
  shrink: z.boolean().optional(),
  basis: width.optional(),
  alignSelf: alignment.optional()
}
const box = {
  ...item,
  width: width.optional(),
  minWidth: size.optional(),
  maxWidth: size.optional(),
  minHeight: size.optional(),
  height: size.optional(),
  padding: gap.optional(),
  margin: gap.optional(),
  surface: z.enum(['default', 'muted']).optional(),
  border: z.boolean().optional(),
  radius: z.enum(['none', 'sm', 'md', 'lg']).optional(),
  align: alignment.optional(),
  gap: gap.default('md')
}
const trigger = z.strictObject({ label: z.string().regex(/\S/) })
const rowData = z.record(z.string(), z.union([z.string(), z.number(), z.null()]))
const options = z.array(z.string()).min(1)
const textTone = z.enum(['default', 'muted', 'info', 'success', 'warning', 'error'])
const field = {
  name: z.string().min(1).describe('Field name; a Button message references the value as {name}.'),
  label: z.string().optional(),
  required: z.boolean().optional()
}

export const genUiIconSymbol = z
  .string()
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)

export type GenUiGroup = 'layout' | 'display' | 'input'

export interface GenUiComponentDefinition {
  group: GenUiGroup
  /** Containers list child element IDs in `children`; leaves have none. */
  container: boolean
  description: string
  /** `.default()` marks a token's default value; the tool schema leaves it optional. */
  props: z.ZodObject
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
      ...box,
      justify: z.enum(['start', 'center', 'end', 'between']).optional(),
      wrap: z.boolean().optional()
    })
  },
  Grid: {
    group: 'layout',
    container: true,
    description: 'Grid with equal columns by default. Optionally give one width per column.',
    props: z.strictObject({
      columns: z.number().int().min(1).max(4),
      widths: z.array(width).min(1).max(4).optional(),
      ...box
    })
  },
  Scroll: {
    group: 'layout',
    container: true,
    description: 'A vertical region that scrolls when content exceeds the chosen height.',
    props: z.strictObject({ maxHeight: size.default('md') })
  },
  Popover: {
    group: 'layout',
    container: true,
    description: 'A labeled trigger that reveals its children in a popup.',
    props: trigger
  },
  Menu: {
    group: 'layout',
    container: true,
    description: 'A labeled actions menu. Supply one or more labeled Button children directly.',
    props: trigger.extend({ compact: z.boolean().optional() })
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
      ...item,
      variant: z.enum(['title', 'heading', 'body', 'caption', 'code', 'label']).default('body'),
      lineClamp: z.literal([1, 2, 3]).optional().describe('Limit visible lines. Omit truncate when using this.'),
      truncate: z
        .boolean()
        .optional()
        .describe('Use a single line and ellipsis in the space left by adjacent controls.'),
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
      name: z.enum(baseIconNames),
      symbol: genUiIconSymbol
        .optional()
        .describe('Optional local icon name in kebab case. Readers without it display name.'),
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
    container: true,
    description: 'Give either scalar rows or TableRow children. Sort and filter use scalar values by column key.',
    props: z.strictObject({
      columns: z
        .array(
          z.strictObject({
            key: z.string(),
            label: z.string(),
            align: z.enum(['start', 'end']).optional(),
            width: width.optional(),
            overflow: z.enum(['wrap', 'truncate']).optional(),
            sort: z.enum(['text', 'number']).optional()
          })
        )
        .min(1),
      filter: z
        .strictObject({ field: z.string().min(1), key: z.string(), all: z.string().optional() })
        .optional()
        .describe('Match a Select or RadioGroup value to this column. The optional all value shows every row.'),
      rows: z.array(rowData).optional()
    })
  },
  TableRow: {
    group: 'display',
    container: true,
    description:
      'Only under Table. One child per column in order. Use a Stack for multiple controls in a cell. Supply data for sorting and filtering.',
    props: z.strictObject({
      data: rowData.optional()
    })
  },
  List: {
    group: 'display',
    container: true,
    description:
      'Give either string items or one child per item. Use plain for compact rows and preview to expand long lists locally.',
    props: z.strictObject({
      ordered: z.boolean().optional(),
      plain: z.boolean().optional(),
      preview: z
        .strictObject({
          count: z.int().positive(),
          more: z.string().min(1),
          less: z.string().min(1)
        })
        .optional(),
      items: z.array(z.string()).min(1).optional()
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
      series: z.array(z.strictObject({ name: z.string(), values: z.array(z.number()) })).min(1),
      legendLabel: z.string().optional()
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
    props: z.strictObject({
      ...field,
      options,
      defaultValue: z.array(z.string()).optional(),
      hideLabel: z
        .boolean()
        .optional()
        .describe('For a single checkbox with an adjacent label. Keep the accessible name in label.')
    })
  },
  Button: {
    group: 'input',
    container: true,
    description:
      "Clicking sends `message` as a chat message from the user, with each {name} replaced by that field's value. " +
      'The click may come several turns later, so the message must make sense on its own: name what is chosen ' +
      "or asked instead of writing just 'this one' or 'confirm'. Disabled until every required field the " +
      'message references is filled. Group Text, Icon and Badge in Stack or Grid for a custom row. Keep the full accessible name in label.',
    props: z.strictObject({
      ...item,
      label: z.string(),
      message: z.string().min(1).optional(),
      actionRef: z.string().min(1).optional().describe('Plugin-only host binding. In chat always use message instead.'),
      variant: z.enum(['primary', 'secondary', 'outline', 'ghost']).default('primary'),
      size: z.enum(['sm', 'md']).optional(),
      width: width.optional(),
      align: z.enum(['start', 'center']).optional()
    })
  }
} as const satisfies Record<string, GenUiComponentDefinition>

export type GenUiCatalog = typeof genUiCatalog
export type GenUiComponentName = keyof GenUiCatalog

/** A row must size to its contents and have only one focus target. */
export function isButtonContent(node: { type: GenUiComponentName; props: object }): boolean {
  if (node.type === 'Stack' || node.type === 'Grid') return !('height' in node.props)
  return node.type === 'Text' || node.type === 'Icon' || node.type === 'Badge'
}

export const GEN_UI_FIELD_TYPES = ['Input', 'Select', 'RadioGroup', 'CheckboxGroup'] as const
export type GenUiFieldType = (typeof GEN_UI_FIELD_TYPES)[number]

/** Props as a reader sees them with defaults filled in. */
export type GenUiProps<T extends GenUiComponentName> = z.output<GenUiCatalog[T]['props']>

/** Props as the model writes them and the conversation stores them. */
export type GenUiInputProps<T extends GenUiComponentName> = z.input<GenUiCatalog[T]['props']>
