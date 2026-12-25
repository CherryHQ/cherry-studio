import * as SwitchPrimitive from '@radix-ui/react-switch'
import { cva } from 'class-variance-authority'
import { CircleHelp } from 'lucide-react'
import * as React from 'react'
import { useId } from 'react'

import { cn } from '@cherrystudio/ui/lib/utils'

import { Tooltip } from './tooltip'

const switchRootVariants = cva(
  [
    'cs-switch cs-switch-root',
    'group peer relative inline-flex shrink-0 cursor-pointer items-center rounded-full shadow-xs transition-[background-color,box-shadow] duration-150 ease-out',
    'data-[state=checked]:bg-primary data-[state=unchecked]:bg-gray-500/20',
    'disabled:cursor-not-allowed disabled:opacity-40',
    // The track has no border, so a 1px inset ring stands in for border-ring without moving the thumb.
    'focus-visible:inset-ring-1 focus-visible:inset-ring-ring'
  ],
  {
    variants: {
      size: {
        xs: ['h-4.5 w-8'],
        sm: ['h-5 w-9'],
        md: ['h-5.5 w-11'],
        lg: ['h-6 w-11']
      },
      loading: {
        false: null,
        true: ['bg-primary/50!']
      }
    },
    defaultVariants: {
      size: 'md',
      loading: false
    }
  }
)

const switchThumbVariants = cva(
  [
    'cs-switch cs-switch-thumb',
    'pointer-events-none flex items-center justify-center rounded-full bg-white shadow-xs ring-0 transition-transform duration-150 ease-out data-[state=unchecked]:translate-x-0'
  ],
  {
    variants: {
      size: {
        xs: ['ml-[1px] size-4 data-[state=checked]:translate-x-3.5'],
        sm: ['ml-[1px] size-4.5 data-[state=checked]:translate-x-4'],
        md: ['ml-0.5 size-[19px] data-[state=checked]:translate-x-[21px]'],
        lg: ['ml-[3px] size-5 data-[state=checked]:translate-x-4.5']
      },
      loading: {
        false: null,
        true: ['bg-transparent! text-white shadow-none']
      }
    },
    compoundVariants: [
      {
        size: 'xs',
        loading: true,
        className: 'ml-0.5 size-3.5 data-[state=checked]:translate-x-3.5'
      },
      {
        size: 'sm',
        loading: true,
        className: 'ml-0.5 size-3.5 data-[state=checked]:translate-x-4.5'
      },
      {
        size: 'md',
        loading: true,
        className: 'ml-1 size-4 data-[state=checked]:translate-x-5'
      },
      {
        size: 'lg',
        loading: true,
        className: 'ml-1 size-4.5 data-[state=checked]:translate-x-4.5'
      }
    ]
  }
)

const switchThumbSvgVariants = cva(['size-full animate-spin motion-reduce:animate-none'])

// Enhanced Switch component with loading state support
interface SwitchProps extends Omit<React.ComponentProps<typeof SwitchPrimitive.Root>, 'children'> {
  /** When true, displays a loading animation in the switch thumb. Defaults to false when undefined. */
  loading?: boolean
  size?: 'xs' | 'sm' | 'md' | 'lg'
  classNames?: {
    root?: string
    thumb?: string
    thumbSvg?: string
  }
}

function Switch({ loading = false, size = 'md', className, classNames, ...props }: SwitchProps) {
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      className={cn(switchRootVariants({ size, loading }), className, classNames?.root)}
      {...props}>
      <SwitchPrimitive.Thumb
        data-slot="switch-thumb"
        className={cn(switchThumbVariants({ size, loading }), classNames?.thumb)}>
        {loading && (
          <svg
            viewBox="0 0 16 16"
            fill="none"
            aria-hidden="true"
            xmlns="http://www.w3.org/2000/svg"
            className={cn(switchThumbSvgVariants(), classNames?.thumbSvg)}>
            <circle cx="8" cy="8" r="6" stroke="currentColor" strokeOpacity="0.25" strokeWidth="2" />
            <path d="M14 8a6 6 0 0 0-6-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
          </svg>
        )}
      </SwitchPrimitive.Thumb>
    </SwitchPrimitive.Root>
  )
}

interface DescriptionSwitchProps extends SwitchProps {
  /** Text label displayed next to the switch. */
  label: string
  /** Optional helper text shown below the label. */
  description?: string
  descriptionDisplay?: 'inline' | 'tooltip'
  /** Switch position relative to label. Defaults to 'right'. */
  position?: 'left' | 'right'
}

// TODO: It's not finished. We need to use Typography components instead of native html element.
const DescriptionSwitch = ({
  label,
  description,
  descriptionDisplay = 'inline',
  position = 'right',
  size = 'md',
  ...props
}: DescriptionSwitchProps) => {
  const isLeftSide = position === 'left'
  const id = useId()
  return (
    <div className={cn('flex w-full justify-between gap-3 p-2', isLeftSide && 'flex-row-reverse')}>
      <label className={cn('flex cursor-pointer flex-col gap-1')} htmlFor={id}>
        {/* TODO: use standard typography component */}
        <p
          className={cn(
            'font-medium tracking-normal',
            {
              'text-sm leading-4': size === 'sm',
              'text-md leading-4.5': size === 'md',
              'text-lg leading-5.5': size === 'lg'
            },
            isLeftSide && 'text-right'
          )}>
          {label}
          {description && descriptionDisplay === 'tooltip' && (
            <Tooltip content={description} asChild>
              <span
                role="img"
                aria-label={description}
                tabIndex={0}
                onClick={(event) => event.preventDefault()}
                className="ml-1.5 inline-flex align-middle text-muted-foreground">
                <CircleHelp size={14} aria-hidden />
              </span>
            </Tooltip>
          )}
        </p>
        {/* TODO: use standard typography component */}
        {description && descriptionDisplay === 'inline' && (
          <span
            className={cn('text-muted-foreground', {
              'text-[10px] leading-3': size === 'sm',
              'text-xs leading-3.5': size === 'md',
              'text-sm leading-4': size === 'lg'
            })}>
            {description}
          </span>
        )}
      </label>
      <div className="flex items-center justify-center">
        <Switch id={id} size={size} {...props} />
      </div>
    </div>
  )
}

Switch.displayName = 'Switch'

export { DescriptionSwitch, Switch }
export type { SwitchProps }
