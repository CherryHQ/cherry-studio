import type { ComponentProps, InputHTMLAttributes, ReactNode } from 'react'
import React from 'react'

const itemHandler = (onSelect: ((event: Event) => void) | undefined, props: Record<string, unknown>) => ({
  ...props,
  'data-disabled': props.disabled ? '' : undefined,
  disabled: props.disabled as boolean | undefined,
  onClick: (event: Event) => onSelect?.(event),
  type: 'button'
})

const SelectContext = React.createContext<{ onValueChange?: (value: string) => void; value?: string }>({})

export const MockCherrystudioUI = {
  Badge: ({ children, ...props }: { children?: ReactNode }) => <span {...props}>{children}</span>,
  Button: ({ children, loading, ...props }: { children?: ReactNode; loading?: boolean }) => {
    void loading
    return (
      <button type="button" {...props}>
        {children}
      </button>
    )
  },
  Checkbox: ({ checked, onCheckedChange, ...props }: any) => (
    <button
      {...props}
      type="button"
      role="checkbox"
      aria-checked={checked === 'indeterminate' ? 'mixed' : Boolean(checked)}
      onClick={(event) => {
        props.onClick?.(event)
        onCheckedChange?.(!checked)
      }}
    />
  ),
  Combobox: ({ options, value, onChange, placeholder, searchPlaceholder, emptyText, ...props }: any) => {
    void searchPlaceholder
    void emptyText
    const selected = options.find((option: { value: string }) => option.value === value)
    return (
      <div {...props}>
        <button type="button" aria-label={placeholder}>
          {selected ? selected.label : placeholder}
        </button>
        {options.map((option: { value: string; label: ReactNode; icon?: ReactNode }) => (
          <button
            type="button"
            key={option.value}
            aria-pressed={option.value === value}
            onClick={() => onChange(option.value)}>
            {option.icon}
            {option.label}
          </button>
        ))}
      </div>
    )
  },
  ConfirmDialog: ({
    cancelText,
    confirmText,
    content,
    contentClassName,
    description,
    onConfirm,
    open,
    overlayClassName,
    title
  }: any) =>
    open ? (
      <div role="dialog" className={contentClassName} data-overlay-class={overlayClassName}>
        <h2>{title}</h2>
        {description && <p>{description}</p>}
        {content}
        <button type="button">{cancelText ?? 'Cancel'}</button>
        <button type="button" onClick={onConfirm}>
          {confirmText ?? 'Confirm'}
        </button>
      </div>
    ) : null,
  ContextMenu: ({ children }: { children?: ReactNode }) => <div data-testid="context-menu">{children}</div>,
  ContextMenuContent: ({ children, className, ...props }: { children?: ReactNode; className?: string }) => (
    <div data-testid="context-menu-content" className={['z-50', className].filter(Boolean).join(' ')} {...props}>
      {children}
    </div>
  ),
  ContextMenuItem: ({ children, onSelect, ...props }: any) =>
    React.createElement('button', itemHandler(onSelect, props), children),
  ContextMenuItemContent: ({ children, icon, shortcut, ...props }: any) => (
    <span {...props}>
      {icon}
      {children}
      {shortcut ? <span>{shortcut}</span> : null}
    </span>
  ),
  ContextMenuSeparator: (props: any) => <hr data-testid="context-menu-separator" {...props} />,
  ContextMenuShortcut: ({ children, ...props }: { children?: ReactNode }) => <span {...props}>{children}</span>,
  ContextMenuSub: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  ContextMenuSubContent: ({ children, ...props }: { children?: ReactNode }) => <div {...props}>{children}</div>,
  ContextMenuSubTrigger: ({ children, ...props }: { children?: ReactNode }) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
  ContextMenuTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
  ControlRow: ({ as = 'label', control, slotClassName, children, ...props }: any) => {
    const Comp = as === 'div' ? 'div' : 'label'
    return (
      <Comp data-slot="control-row" {...props}>
        <span data-slot="control-slot" className={slotClassName}>
          {control}
        </span>
        {children}
      </Comp>
    )
  },
  ControlSlot: ({ children, ...props }: any) => (
    <span data-slot="control-slot" {...props}>
      {children}
    </span>
  ),
  CustomTag: ({ children, ...props }: { children?: ReactNode }) => <span {...props}>{children}</span>,
  DEFAULT_SELECTOR_CONTENT_HEIGHT: 344,
  DescriptionSwitch: ({ checked, description, disabled, label, onCheckedChange, position = 'right' }: any) => (
    <label data-position={position}>
      <span>{label}</span>
      {description && <span>{description}</span>}
      <input
        type="checkbox"
        role="switch"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onCheckedChange?.(event.target.checked)}
      />
    </label>
  ),
  Switch: ({ checked, disabled, onCheckedChange, 'aria-label': ariaLabel }: any) => (
    <input
      type="checkbox"
      role="switch"
      aria-label={ariaLabel}
      checked={checked}
      disabled={disabled}
      onChange={(event) => onCheckedChange?.(event.target.checked)}
    />
  ),
  Dialog: ({ children, open }: { children?: ReactNode; open?: boolean }) => (open ? <>{children}</> : null),
  DialogContent: ({ children, closeOnOverlayClick, showCloseButton, surface, ...props }: any) => {
    void closeOnOverlayClick
    void showCloseButton
    void surface
    return (
      <div role="dialog" {...props}>
        {children}
      </div>
    )
  },
  DialogFooter: ({ children, ...props }: { children?: ReactNode }) => <div {...props}>{children}</div>,
  DialogHeader: ({ children, ...props }: { children?: ReactNode }) => <div {...props}>{children}</div>,
  DialogTitle: ({ children, ...props }: { children?: ReactNode }) => <h2 {...props}>{children}</h2>,
  Divider: (props: Record<string, unknown>) => <hr {...props} />,
  EmptyState: ({ description, title }: { description?: string; title: string }) => (
    <div>
      <h2>{title}</h2>
      {description && <p>{description}</p>}
    </div>
  ),
  FieldError: ({ children, ...props }: { children?: ReactNode }) => <p {...props}>{children}</p>,
  FloatingSurface: ({ children, ...props }: ComponentProps<'div'>) => (
    <div data-slot="floating-surface" {...props}>
      {children}
    </div>
  ),
  Input: (props: InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
  Label: ({ children, ...props }: { children?: ReactNode }) => <label {...props}>{children}</label>,
  // Content deliberately dropped: a tooltip is not an accessible name, so a trigger that
  // depends on it for meaning is a bug the test should catch, not one the mock hides.
  NormalTooltip: ({ children }: { children?: ReactNode }) => <>{children}</>,
  HelpTooltip: ({ content }: { content?: ReactNode }) => (
    <span role="img" aria-label={typeof content === 'string' ? content : undefined} tabIndex={0} />
  ),
  PageHeader: ({
    title,
    subtitle,
    actions,
    titleClassName,
    ...props
  }: {
    title?: ReactNode
    subtitle?: ReactNode
    actions?: ReactNode
    titleClassName?: string
    className?: string
  }) => (
    <div {...props}>
      <h1 className={titleClassName}>{title}</h1>
      {subtitle && <p>{subtitle}</p>}
      {actions}
    </div>
  ),
  RowFlex: ({ children, ...props }: { children?: ReactNode }) => <div {...props}>{children}</div>,
  ScrollArea: ({
    children,
    viewportProps,
    contentProps,
    orientation,
    type,
    scrollHideDelay,
    ...props
  }: ComponentProps<'div'> & {
    viewportProps?: ComponentProps<'div'>
    contentProps?: ComponentProps<'div'>
    orientation?: string
    type?: string
    scrollHideDelay?: number
  }) => {
    void orientation
    void type
    void scrollHideDelay
    return (
      <div data-slot="scroll-area" {...props}>
        <div data-slot="scroll-area-viewport" {...viewportProps}>
          <div data-slot="scroll-area-content" {...contentProps}>
            {children}
          </div>
        </div>
      </div>
    )
  },
  Select: ({ children, onValueChange, value, ...props }: any) => (
    <SelectContext.Provider value={{ onValueChange, value }}>
      <div data-testid="select" data-value={value} {...props}>
        {children}
      </div>
    </SelectContext.Provider>
  ),
  SelectDropdown: ({ items, onSelect, renderItem, renderSelected, selectedId, placeholder }: any) => {
    const selected = items.find((item: { id: string }) => item.id === selectedId)
    return (
      <div>
        <button type="button" aria-label={placeholder}>
          {selected ? renderSelected(selected) : placeholder}
        </button>
        {items.map((item: { id: string }) => (
          <button type="button" key={item.id} onClick={() => onSelect(item.id)}>
            {renderItem(item, item.id === selectedId)}
          </button>
        ))}
      </div>
    )
  },
  SelectContent: ({ children, ...props }: any) => (
    <div data-testid="select-content" {...props}>
      {children}
    </div>
  ),
  SelectItem: ({ children, value, ...props }: any) => {
    const context = React.useContext(SelectContext)
    return (
      <button
        {...props}
        type="button"
        data-testid="select-item"
        data-value={value}
        onClick={(event) => {
          props.onClick?.(event)
          context.onValueChange?.(value)
        }}>
        {children}
      </button>
    )
  },
  SelectTrigger: ({ children, ...props }: any) => (
    <button type="button" data-testid="select-trigger" {...props}>
      {children}
    </button>
  ),
  SelectValue: ({ children, placeholder, ...props }: any) => (
    <span data-testid="select-value" {...props}>
      {children ?? placeholder}
    </span>
  ),
  SearchInput: ({ value, onChange, onClear, clearLabel, ...props }: any) => (
    <div>
      <input type="search" value={value} onChange={onChange} {...props} />
      {onClear && clearLabel && value ? <button type="button" aria-label={clearLabel} onClick={onClear} /> : null}
    </div>
  ),
  SegmentedControl: ({ options, value, onValueChange, ...props }: any) => (
    <div role="radiogroup" {...props}>
      {options.map((option: { value: string; label: ReactNode }) => (
        <button
          type="button"
          role="radio"
          aria-checked={option.value === value}
          key={option.value}
          onClick={() => onValueChange(option.value)}>
          {option.label}
        </button>
      ))}
    </div>
  ),
  Selector: {
    Root: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    DialogRoot: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    Trigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
    Content: ({ children, ...props }: any) => <div {...props}>{children}</div>,
    DialogContent: ({ children, label, ...props }: any) => (
      <div role="dialog" aria-label={label} {...props}>
        {children}
      </div>
    ),
    Search: ({ value, onChange, placeholder, dataTestId, children }: any) => (
      <div>
        <input
          value={value}
          placeholder={placeholder}
          data-testid={dataTestId}
          onChange={(e) => onChange?.(e.target.value)}
        />
        {children}
      </div>
    ),
    Filter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    MultiSelectBar: ({ label, checked, onCheckedChange, switchTestId, ...props }: any) => (
      <div {...props}>
        <span>{label}</span>
        <input
          type="checkbox"
          role="switch"
          checked={checked}
          data-testid={switchTestId}
          onChange={(e) => onCheckedChange?.(e.target.checked)}
        />
      </div>
    ),
    Body: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    Footer: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    Action: ({ children, icon, onClick, disabled, ...props }: any) => (
      <button type="button" disabled={disabled} onClick={onClick} {...props}>
        {icon}
        {children}
      </button>
    ),
    SelectableAction: ({ children, icon, selected, onClick, disabled, ...props }: any) => (
      <button type="button" aria-pressed={selected} disabled={disabled} onClick={onClick} {...props}>
        {icon}
        {children}
      </button>
    )
  },
  useSelectorLayout: () => ({ availableListHeight: undefined, portalContainer: null, contentElement: null }),
  Skeleton: (props: Record<string, unknown>) => <div {...props} />,
  ToggleGroup: ({ children, value, onValueChange, type, variant, size, ...props }: any) => {
    void variant
    void size
    return (
      <div data-slot="toggle-group" data-value={Array.isArray(value) ? value.join(',') : value} {...props}>
        {React.Children.map(children, (child) =>
          React.isValidElement(child)
            ? React.cloneElement(child as React.ReactElement<any>, {
                __groupValue: value,
                __groupType: type,
                __onGroupChange: onValueChange
              })
            : child
        )}
      </div>
    )
  },
  ToggleGroupItem: ({ children, value, __groupValue, __groupType, __onGroupChange, variant, size, ...props }: any) => {
    void variant
    void size
    const isSelected = Array.isArray(__groupValue) ? __groupValue.includes(value) : __groupValue === value
    return (
      <button
        type="button"
        role={__groupType === 'single' ? 'radio' : 'button'}
        aria-checked={__groupType === 'single' ? isSelected : undefined}
        aria-pressed={__groupType === 'multiple' ? isSelected : undefined}
        data-state={isSelected ? 'on' : 'off'}
        onClick={() => {
          if (__groupType === 'multiple') {
            const current = Array.isArray(__groupValue) ? __groupValue : []
            __onGroupChange?.(isSelected ? current.filter((item: string) => item !== value) : [...current, value])
          } else {
            __onGroupChange?.(isSelected ? '' : value)
          }
        }}
        {...props}>
        {children}
      </button>
    )
  }
}
