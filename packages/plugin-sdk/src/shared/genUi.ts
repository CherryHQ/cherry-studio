import {
  type GenUiCatalog,
  genUiCatalog,
  type GenUiComponentName,
  type GenUiFieldType,
  type GenUiInputProps
} from '@cherrystudio/gen-ui-protocol'

const aliases = { Box: 'Stack', Row: 'Stack', Spacer: 'Stack' } as const
type Alias = keyof typeof aliases
type Name = GenUiComponentName | Alias
type Kind<T extends Name> = T extends Alias ? (typeof aliases)[T] : T

type TextContent<T extends 'Text' | 'Badge', K extends keyof GenUiInputProps<T>> = Omit<GenUiInputProps<T>, K> &
  ((Pick<GenUiInputProps<T>, K> & { children?: never }) | ({ [P in K]?: never } & { children: string }))

type TextLayout =
  | { truncate?: boolean; lineClamp?: never }
  | { truncate?: false; lineClamp?: GenUiInputProps<'Text'>['lineClamp'] }

type ButtonProps<Mode> = Omit<GenUiInputProps<'Button'>, 'actionRef' | 'message'> &
  (
    | { actionRef: string; message?: never; onClick?: never }
    | (Mode extends 'worker'
        ? { onClick: () => void; actionRef?: never; message?: never }
        : { message: string; actionRef?: never; onClick?: never })
  )

type FieldValue<T> = T extends 'CheckboxGroup' ? string[] : string
type Control<T, Mode> = Mode extends 'worker'
  ? T extends GenUiFieldType
    ? { value: FieldValue<T>; onChange: (value: FieldValue<T>) => void } | { value?: never; onChange?: never }
    : T extends 'Button'
      ? { disabled?: boolean }
      : unknown
  : unknown

type Overrides<Children, Mode> = {
  Text: TextContent<'Text', 'text'> & TextLayout
  Badge: TextContent<'Badge', 'label'>
  Button: ButtonProps<Mode> & { children?: Children }
  Row: GenUiInputProps<'Stack'> & { direction?: 'horizontal'; children?: Children }
  Spacer: { children?: never }
}

type Props<T extends Name, Children, Mode> = Control<T, Mode> &
  (Kind<T> extends 'Stack' | 'Grid' ? { id?: string } : { id: string }) &
  (T extends keyof Overrides<Children, Mode>
    ? Overrides<Children, Mode>[T]
    : GenUiInputProps<Kind<T>> &
        (GenUiCatalog[Kind<T>]['container'] extends true ? { children?: Children } : { children?: never }))

type Input = { id?: string; children?: unknown; [key: string]: unknown }

/** Resolve author conveniences before either JSX runtime sees the catalog node. */
export function createUi<Children, Result, Mode extends 'server' | 'worker'>(
  emit: (type: GenUiComponentName, props: Input) => Result
) {
  const components = {} as Record<Name, (props: Input) => Result>
  for (const name of [...Object.keys(genUiCatalog), ...Object.keys(aliases)] as Name[]) {
    const type = Object.hasOwn(aliases, name) ? aliases[name as Alias] : (name as GenUiComponentName)
    components[name] = (input) => {
      if ('className' in input || 'style' in input) throw new Error('Use layout tokens instead of className or style')
      if (name === 'Text' || name === 'Badge') {
        const { children, ...props } = input
        if (props.truncate && props.lineClamp !== undefined) throw new Error('Use truncate or lineClamp')
        const key = name === 'Text' ? 'text' : 'label'
        if (children !== undefined) {
          if (typeof children !== 'string' || key in props) throw new Error('Supply ' + key + ' or one string child')
          props[key] = children
        }
        return emit(type, props)
      }
      switch (name) {
        case 'Row':
          if (input.direction !== undefined && input.direction !== 'horizontal')
            throw new Error('Row must be horizontal')
          return emit(type, { ...input, direction: 'horizontal' })
        case 'Box':
          return emit(type, { gap: 'none', ...input })
        case 'Spacer':
          if (Object.keys(input).some((k) => k !== 'id')) throw new Error('Spacer takes only an optional id')
          return emit(type, { id: input.id, gap: 'none', grow: true })
        default:
          return emit(type, input)
      }
    }
  }
  return Object.freeze(components) as { readonly [T in Name]: (props: Props<T, Children, Mode>) => Result }
}

/** Reserve explicit IDs before filling layout gaps. Worker wrappers and restored fallback wrappers can coexist. */
export function layoutIds<T extends { type: string }>(
  roots: T[],
  prefix: string,
  idOf: (node: T) => string | undefined,
  childrenOf: (node: T) => T[] | undefined
) {
  const ids = new Map<T, string>()
  const reserved = new Set<string>()
  const pending = roots.slice().reverse()
  while (pending.length) {
    const node = pending.pop()!
    const id = idOf(node)
    if (id === undefined ? node.type !== 'Stack' && node.type !== 'Grid' : typeof id !== 'string' || !id)
      throw new Error(node.type + ' requires an id')
    if (ids.has(node) || (id !== undefined && reserved.has(id))) throw new Error('Duplicate element ID: ' + id)
    if (id !== undefined) reserved.add(id)
    ids.set(node, id ?? '')
    const children = childrenOf(node)
    if (children) for (let i = children.length - 1; i >= 0; i--) pending.push(children[i])
  }
  let next = 0
  for (const [node, id] of ids)
    if (!id) {
      while (reserved.has(prefix + next)) next++
      ids.set(node, prefix + next++)
    }
  return ids
}
