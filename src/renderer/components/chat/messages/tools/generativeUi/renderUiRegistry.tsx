import { defineCatalog } from '@json-render/core'
import { defineRegistry, useStateBinding, useStateStore } from '@json-render/react'
import { schema } from '@json-render/react/schema'
import { Minus, TrendingDown, TrendingUp } from 'lucide-react'
import { Children, type ReactNode, useId } from 'react'
import * as z from 'zod'

import {
  Alert,
  Badge,
  Button,
  Checkbox,
  Input,
  Label,
  Progress,
  RadioGroup,
  RadioGroupItem,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Separator,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea
} from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { Chart } from '@renderer/components/Chart'
import { fillRenderUiMessage, renderUiComponents } from '@shared/ai/renderUi'

import { fieldStatePath, formatFieldValue, useRenderUiForm } from './renderUiForm'

const renderComponents = {
  ...renderUiComponents,
  // buildRenderUiView hands Tabs the labels of its Tab children.
  Tabs: { ...renderUiComponents.Tabs, props: z.object({ labels: z.array(z.string()) }) }
}

const catalog = defineCatalog(schema, {
  components: Object.fromEntries(
    Object.entries(renderComponents).map(([name, { props, description }]) => [name, { props, description }])
  ) as {
    [K in keyof typeof renderComponents]: { props: (typeof renderComponents)[K]['props']; description: string }
  },
  actions: {}
})

const GAP = { none: 'gap-0', xs: 'gap-1', sm: 'gap-2', md: 'gap-3', lg: 'gap-5' } as const
const ALIGN = { start: 'items-start', center: 'items-center', end: 'items-end', stretch: 'items-stretch' } as const
const JUSTIFY = {
  start: 'justify-start',
  center: 'justify-center',
  end: 'justify-end',
  between: 'justify-between'
} as const
const COLUMNS = { 1: 'grid-cols-1', 2: 'grid-cols-2', 3: 'grid-cols-3', 4: 'grid-cols-4' } as const
const PADDING = { sm: 'p-3', md: 'p-4', lg: 'p-6' } as const
const BADGE_TONE = {
  neutral: '',
  info: 'border-info-border bg-info-subtle text-info-subtle-foreground',
  success: 'border-success-border bg-success-subtle text-success-subtle-foreground',
  warning: 'border-warning-border bg-warning-subtle text-warning-subtle-foreground',
  error: 'border-error-border bg-error-subtle text-error-subtle-foreground'
} as const
const TEXT_VARIANT = {
  title: 'text-lg font-semibold',
  heading: 'text-base font-semibold',
  body: 'text-sm',
  caption: 'text-xs text-muted-foreground',
  code: 'w-fit rounded bg-muted px-1.5 py-0.5 font-mono text-xs'
} as const
const TEXT_TONE = {
  default: '',
  muted: 'text-muted-foreground',
  info: 'text-info',
  success: 'text-success',
  warning: 'text-warning',
  error: 'text-error'
} as const
const WEIGHT = { regular: 'font-normal', medium: 'font-medium', semibold: 'font-semibold', bold: 'font-bold' } as const
const TEXT_ALIGN = { start: 'text-start', center: 'text-center', end: 'text-end' } as const
const CHART_HEIGHT = { sm: 'h-48', md: 'h-64', lg: 'h-80' } as const
const TREND = {
  up: { icon: TrendingUp, className: 'text-success' },
  down: { icon: TrendingDown, className: 'text-error' },
  flat: { icon: Minus, className: 'text-muted-foreground' }
} as const

const BUTTON_VARIANT = { primary: 'default', secondary: 'secondary', outline: 'outline' } as const

function useFieldValue<T>(field: { name: string; defaultValue?: T }) {
  const [value, setValue] = useStateBinding<T>(fieldStatePath(field.name))
  return [value ?? field.defaultValue, setValue] as const
}

interface FieldShellProps {
  label?: string
  required?: boolean
  /** Single control: the label points at it. Groups pass `labelId` and reference it instead. */
  htmlFor?: string
  labelId?: string
  children: ReactNode
}

function FieldShell({ label, required, htmlFor, labelId, children }: FieldShellProps) {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {label && (
        <Label id={labelId} htmlFor={htmlFor} required={required}>
          {label}
        </Label>
      )}
      {children}
    </div>
  )
}

export const { registry: renderUiRegistry } = defineRegistry(catalog, {
  components: {
    Stack: ({ props, children }) => (
      <div
        className={cn(
          'flex min-w-0',
          props.direction === 'horizontal' ? 'flex-row' : 'flex-col',
          GAP[props.gap ?? 'md'],
          props.align && ALIGN[props.align],
          props.justify && JUSTIFY[props.justify],
          props.wrap && 'flex-wrap'
        )}>
        {children}
      </div>
    ),
    Grid: ({ props, children }) => (
      <div className={cn('grid min-w-0', COLUMNS[props.columns as keyof typeof COLUMNS], GAP[props.gap ?? 'md'])}>
        {children}
      </div>
    ),
    Card: ({ props, children }) => (
      <section
        className={cn(
          'flex min-w-0 flex-col gap-3 rounded-lg border border-border bg-card text-card-foreground',
          PADDING[props.padding ?? 'md']
        )}>
        {(props.title || props.description) && (
          <header className="flex flex-col gap-1">
            {props.title && <h3 className="font-semibold text-sm">{props.title}</h3>}
            {props.description && <p className="text-muted-foreground text-xs">{props.description}</p>}
          </header>
        )}
        {children}
      </section>
    ),
    Tabs: ({ props, children }) => {
      const panels = Children.toArray(children)
      return (
        <Tabs defaultValue="0">
          <TabsList>
            {props.labels.map((label, index) => (
              <TabsTrigger key={index} value={String(index)}>
                {label}
              </TabsTrigger>
            ))}
          </TabsList>
          {props.labels.map((_, index) => (
            <TabsContent key={index} value={String(index)}>
              {panels[index]}
            </TabsContent>
          ))}
        </Tabs>
      )
    },
    Tab: ({ children }) => <div className="flex min-w-0 flex-col gap-3">{children}</div>,
    Text: ({ props }) => (
      <p
        className={cn(
          'whitespace-pre-wrap break-words',
          TEXT_VARIANT[props.variant ?? 'body'],
          TEXT_TONE[props.tone ?? 'default'],
          props.weight && WEIGHT[props.weight],
          props.align && TEXT_ALIGN[props.align]
        )}>
        {props.text}
      </p>
    ),
    Metric: ({ props }) => {
      const trend = props.trend ? TREND[props.trend] : undefined
      return (
        <div className="flex min-w-0 flex-col gap-1">
          <span className="text-muted-foreground text-xs">{props.label}</span>
          <span className="font-semibold text-2xl tabular-nums">{props.value}</span>
          {props.delta && (
            <span className={cn('flex items-center gap-1 text-xs', trend?.className ?? 'text-muted-foreground')}>
              {trend && <trend.icon size={14} />}
              {props.delta}
            </span>
          )}
        </div>
      )
    },
    Badge: ({ props }) => <Badge className={BADGE_TONE[props.tone ?? 'neutral']}>{props.label}</Badge>,
    Progress: ({ props }) => (
      <div className="flex min-w-0 flex-col gap-1.5">
        {props.label && (
          <div className="flex justify-between text-xs">
            <span>{props.label}</span>
            <span className="text-muted-foreground tabular-nums">{Math.round(props.value)}%</span>
          </div>
        )}
        <Progress value={props.value} />
      </div>
    ),
    Alert: ({ props }) => (
      <Alert
        type={props.tone ?? 'info'}
        showIcon
        message={props.title ?? props.text}
        description={props.title ? props.text : undefined}
      />
    ),
    Table: ({ props }) => (
      <Table>
        <TableHeader>
          <TableRow>
            {props.columns.map((column) => (
              <TableHead key={column.key} className={column.align === 'end' ? 'text-end' : undefined}>
                {column.label}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {props.rows.map((row, rowIndex) => (
            <TableRow key={rowIndex}>
              {props.columns.map((column) => (
                <TableCell
                  key={column.key}
                  className={cn('whitespace-normal', column.align === 'end' && 'text-end tabular-nums')}>
                  {row[column.key] ?? ''}
                </TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    ),
    List: ({ props }) => {
      const ListTag = props.ordered ? 'ol' : 'ul'
      return (
        <ListTag className={cn('flex flex-col gap-1 pl-5 text-sm', props.ordered ? 'list-decimal!' : 'list-disc!')}>
          {props.items.map((item, index) => (
            <li key={index}>{item}</li>
          ))}
        </ListTag>
      )
    },
    Divider: () => <Separator />,
    Chart: ({ props }) => {
      const className = cn('w-full', CHART_HEIGHT[props.height ?? 'md'])
      const ariaLabel = props.title ?? props.type
      const chart =
        props.type === 'pie' ? (
          <Chart
            type="pie"
            ariaLabel={ariaLabel}
            className={className}
            data={props.categories.map((name, index) => ({ name, value: props.series[0]?.values[index] ?? 0 }))}
          />
        ) : (
          <Chart
            type={props.type}
            ariaLabel={ariaLabel}
            className={className}
            categories={props.categories}
            series={props.series.map((series) => ({ name: series.name, values: series.values }))}
            horizontal={props.horizontal}
            stack={props.stacked ? 'total' : undefined}
          />
        )
      return (
        <figure className="flex min-w-0 flex-col gap-2">
          {props.title && <figcaption className="font-medium text-sm">{props.title}</figcaption>}
          {chart}
        </figure>
      )
    },
    Input: ({ props }) => {
      const { enabled } = useRenderUiForm()
      const id = useId()
      const [value = '', setValue] = useFieldValue(props)
      return (
        <FieldShell label={props.label} required={props.required} htmlFor={id}>
          {props.multiline ? (
            <Textarea.Input
              id={id}
              rows={3}
              value={value}
              onValueChange={setValue}
              placeholder={props.placeholder}
              disabled={!enabled}
            />
          ) : (
            <Input
              id={id}
              value={value}
              onChange={(event) => setValue(event.target.value)}
              placeholder={props.placeholder}
              disabled={!enabled}
            />
          )}
        </FieldShell>
      )
    },
    Select: ({ props }) => {
      const { enabled } = useRenderUiForm()
      const id = useId()
      const [value = '', setValue] = useFieldValue(props)
      return (
        <FieldShell label={props.label} required={props.required} htmlFor={id}>
          <Select value={value} onValueChange={setValue} disabled={!enabled}>
            <SelectTrigger id={id} className="w-full">
              <SelectValue placeholder={props.placeholder} />
            </SelectTrigger>
            <SelectContent>
              {props.options.map((option) => (
                <SelectItem key={option} value={option}>
                  {option}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FieldShell>
      )
    },
    RadioGroup: ({ props }) => {
      const { enabled } = useRenderUiForm()
      const id = useId()
      const [value = '', setValue] = useFieldValue(props)
      return (
        <FieldShell label={props.label} required={props.required} labelId={`${id}-label`}>
          <RadioGroup
            value={value}
            onValueChange={setValue}
            disabled={!enabled}
            aria-labelledby={props.label ? `${id}-label` : undefined}
            className={props.direction === 'horizontal' ? 'flex flex-wrap gap-4' : 'grid gap-2'}>
            {props.options.map((option, index) => (
              <div key={option} className="flex items-center gap-2">
                <RadioGroupItem id={`${id}-${index}`} value={option} />
                <Label htmlFor={`${id}-${index}`} className="font-normal">
                  {option}
                </Label>
              </div>
            ))}
          </RadioGroup>
        </FieldShell>
      )
    },
    CheckboxGroup: ({ props }) => {
      const { enabled } = useRenderUiForm()
      const id = useId()
      const [value = [], setValue] = useFieldValue(props)
      return (
        <FieldShell label={props.label} required={props.required} labelId={`${id}-label`}>
          <div role="group" aria-labelledby={props.label ? `${id}-label` : undefined} className="grid gap-2">
            {props.options.map((option, index) => (
              <div key={option} className="flex items-center gap-2">
                <Checkbox
                  id={`${id}-${index}`}
                  checked={value.includes(option)}
                  disabled={!enabled}
                  onCheckedChange={(checked) =>
                    setValue(
                      props.options.filter((item) => (item === option ? checked === true : value.includes(item)))
                    )
                  }
                />
                <Label htmlFor={`${id}-${index}`} className="font-normal">
                  {option}
                </Label>
              </div>
            ))}
          </div>
        </FieldShell>
      )
    },
    Button: ({ props }) => {
      const form = useRenderUiForm()
      const { get } = useStateStore()
      const valueOf = (name: string) => {
        const field = form.fields.get(name)
        // An empty optional field fills in as nothing; only an unknown name keeps its placeholder.
        return field && (formatFieldValue(get(fieldStatePath(name)) ?? field.props.defaultValue) ?? '')
      }
      const missing = [...form.fields.values()].some((field) => field.props.required && !valueOf(field.props.name))
      return (
        <Button
          className="w-fit"
          variant={BUTTON_VARIANT[props.variant ?? 'primary']}
          disabled={!form.enabled || missing}
          onClick={() => form.send(fillRenderUiMessage(props.message, valueOf))}>
          {props.label}
        </Button>
      )
    }
  }
})
