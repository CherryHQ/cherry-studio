import { cva, type VariantProps } from 'class-variance-authority'
import type { ComponentType } from 'react'

import { cn } from '@cherrystudio/ui/lib/utils'

/** Default stroke width for UI icons across Cherry Studio. */
export const DEFAULT_ICON_STROKE_WIDTH = 1.5

export const ICON_SIZES = {
  xs: 12,
  sm: 14,
  md: 16,
  lg: 20,
  xl: 24
} as const

export type IconSize = keyof typeof ICON_SIZES

export const iconVariants = cva('shrink-0', {
  variants: {
    size: {
      xs: 'size-3',
      sm: 'size-3.5',
      md: 'size-4',
      lg: 'size-5',
      xl: 'size-6'
    },
    tone: {
      default: '',
      muted: 'lucide-custom text-muted-foreground',
      primary: 'lucide-custom text-primary',
      info: 'lucide-custom text-info',
      success: 'lucide-custom text-success',
      warning: 'lucide-custom text-warning',
      error: 'lucide-custom text-error',
      destructive: 'lucide-custom text-destructive'
    }
  },
  defaultVariants: {
    tone: 'default'
  }
})

export type IconTone = NonNullable<VariantProps<typeof iconVariants>['tone']>

export interface IconGlyphProps {
  className?: string
  size?: number
  strokeWidth?: number
  'aria-hidden'?: boolean
  'aria-label'?: string
  role?: string
}

export type IconGlyphComponent = ComponentType<IconGlyphProps>

export interface UiIconProps {
  /** Vector icon component (typically a Lucide icon or compatible glyph component). */
  icon: IconGlyphComponent
  /** Named size token or explicit pixel size. Omit to default to `md` via CSS so `className` can override cleanly. */
  size?: IconSize | number
  /** Semantic foreground tone. Non-default tones add `lucide-custom` so `Button` does not override them. */
  tone?: IconTone
  /** Stroke width passed to the underlying icon component. Defaults to `DEFAULT_ICON_STROKE_WIDTH` (1.5). */
  strokeWidth?: number
  className?: string
  'aria-hidden'?: boolean | 'true' | 'false'
  'aria-label'?: string
  role?: string
}

/**
 * Shared UI icon primitive that applies Cherry Studio's default icon size scale,
 * stroke weight, and semantic tone contract.
 */
export function Icon({
  icon: Glyph,
  size,
  tone = 'default',
  strokeWidth = DEFAULT_ICON_STROKE_WIDTH,
  className,
  'aria-hidden': ariaHidden,
  'aria-label': ariaLabel,
  role
}: UiIconProps) {
  const sizeVariant: IconSize | undefined = typeof size === 'number' ? undefined : (size ?? 'md')
  const pixelSize = typeof size === 'number' ? size : typeof size === 'string' ? ICON_SIZES[size] : undefined
  const normalizedAriaHidden = ariaHidden === 'true' ? true : ariaHidden === 'false' ? false : ariaHidden
  return (
    <Glyph
      size={pixelSize}
      strokeWidth={strokeWidth}
      aria-hidden={normalizedAriaHidden ?? (ariaLabel ? undefined : true)}
      aria-label={ariaLabel}
      role={role ?? (ariaLabel ? 'img' : undefined)}
      className={cn(iconVariants({ size: sizeVariant, tone }), className)}
    />
  )
}
