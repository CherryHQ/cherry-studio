import { cva, type VariantProps } from 'class-variance-authority'
import * as SliderPrimitive from 'radix-ui/slider'
import * as React from 'react'

import { cn } from '@cherrystudio/ui/lib/utils'

type SliderMark = {
  value: number
  label: React.ReactNode
}

const sliderTrackVariants = cva(
  cn(
    'relative grow overflow-hidden rounded-full bg-primary/10',
    'data-[orientation=horizontal]:w-full data-[orientation=vertical]:h-full'
  ),
  {
    variants: {
      size: {
        sm: 'data-[orientation=horizontal]:h-1 data-[orientation=vertical]:w-1',
        md: 'data-[orientation=horizontal]:h-1.5 data-[orientation=vertical]:w-1.5',
        lg: 'data-[orientation=horizontal]:h-2 data-[orientation=vertical]:w-2'
      }
    },
    defaultVariants: {
      size: 'md'
    }
  }
)

const sliderThumbVariants = cva(
  cn(
    'block shrink-0 rounded-full border border-background bg-primary shadow-xs transition-[color,box-shadow]',
    'ring-primary/30 hover:ring-4',
    'disabled:pointer-events-none disabled:opacity-50'
  ),
  {
    variants: {
      size: {
        sm: 'size-3.5',
        md: 'size-4',
        lg: 'size-5'
      }
    },
    defaultVariants: {
      size: 'md'
    }
  }
)

const sliderMarkLabelVariants = cva('absolute top-0 leading-none whitespace-nowrap text-muted-foreground', {
  variants: {
    size: {
      sm: 'text-[10px]',
      md: 'text-xs',
      lg: 'text-sm'
    }
  },
  defaultVariants: {
    size: 'md'
  }
})

const sliderValueLabelVariants = cva(
  cn(
    'pointer-events-none absolute left-1/2 -translate-x-1/2 -translate-y-full',
    'rounded bg-primary px-1.5 py-0.5 text-primary-foreground',
    'scale-0 opacity-0 transition-[transform,opacity] group-hover:scale-100 group-hover:opacity-100'
  ),
  {
    variants: {
      size: {
        sm: '-top-1 text-[10px]',
        md: '-top-1.5 text-xs',
        lg: '-top-2 text-sm'
      }
    },
    defaultVariants: {
      size: 'md'
    }
  }
)

function Slider({
  className,
  defaultValue,
  value,
  min = 0,
  max = 100,
  step = 1,
  snapOnRelease = false,
  size,
  marks,
  orientation = 'horizontal',
  showValueLabel,
  formatValueLabel,
  getThumbAriaLabel,
  getThumbAriaValueText,
  onValueChange,
  onValueCommit,
  ...props
}: React.ComponentProps<typeof SliderPrimitive.Root> &
  VariantProps<typeof sliderTrackVariants> & {
    /** Single-thumb sliders can track the pointer continuously and settle onto a step on release. */
    snapOnRelease?: boolean
    marks?: SliderMark[]
    showValueLabel?: boolean
    formatValueLabel?: (value: number) => React.ReactNode
    getThumbAriaLabel?: (index: number) => string
    getThumbAriaValueText?: (value: number, index: number) => string
  }) {
  const [localValues, setLocalValues] = React.useState(() =>
    Array.isArray(value) ? value : Array.isArray(defaultValue) ? defaultValue : [min]
  )

  React.useEffect(() => {
    if (Array.isArray(value)) {
      setLocalValues(value)
    }
  }, [value])

  const rootRef = React.useRef<HTMLSpanElement>(null)
  const dragRef = React.useRef<{
    pointerId: number
    left: number
    width: number
    value: number
    startValue: number
  } | null>(null)
  const pendingCommitRef = React.useRef<number | null>(null)
  const selectedRef = React.useRef(localValues[0])
  const canSnap = snapOnRelease && localValues.length === 1
  const reversedRef = React.useRef(false)
  const computedDirRef = React.useRef<string>('ltr')
  const isVertical = orientation === 'vertical'
  const snapValue = React.useCallback(
    (val: number) => Math.min(max, Math.max(min, Number((min + Math.round((val - min) / step) * step).toFixed(10)))),
    [max, min, step]
  )

  const paintPosition = React.useCallback(
    (val: number) => {
      const root = rootRef.current
      const thumb = root?.querySelector<HTMLElement>('[data-slot="slider-thumb"]')
      const range = root?.querySelector<HTMLElement>('[data-slot="slider-range"]')
      const carrier = thumb?.parentElement
      if (!root || !thumb || !range || !carrier) return
      const ratio = max === min ? 0 : (val - min) / (max - min)
      // Percentage transforms keep resizing independent of pointer-time layout reads.
      carrier.style.left = '0'
      carrier.style.direction = 'ltr'
      const position = reversedRef.current ? 1 - ratio : ratio
      carrier.style.width = isVertical ? '' : '100%'
      carrier.style.height = isVertical ? '100%' : ''
      carrier.style.pointerEvents = 'none'
      carrier.style.transform = isVertical
        ? `translate3d(0, ${position * 100}%, 0)`
        : `translate3d(${position * 100}%, 0, 0)`
      thumb.style.transform = isVertical ? `translateY(${-position * 100}%)` : `translateX(${-position * 100}%)`
      thumb.style.pointerEvents = 'auto'
      range.style.left = '0'
      range.style.right = '0'
      range.style.transformOrigin = isVertical
        ? reversedRef.current
          ? 'bottom'
          : 'top'
        : reversedRef.current
          ? 'right'
          : 'left'
      range.style.transform = isVertical ? `scaleY(${ratio})` : `scaleX(${ratio})`
      thumb.setAttribute('aria-valuenow', String(Number(val.toFixed(10))))
      const label = getThumbAriaValueText?.(snapValue(val), 0)
      if (label !== undefined) thumb.setAttribute('aria-valuetext', label)
    },
    [getThumbAriaValueText, isVertical, max, min, snapValue]
  )

  const finishPointer = React.useCallback(
    (commit: boolean) => {
      const drag = dragRef.current
      if (!drag) return
      dragRef.current = null
      rootRef.current?.removeAttribute('data-dragging')
      pendingCommitRef.current = commit ? drag.startValue : null
      // Reconcile after the event batch so controlled parents can accept or reject the attempted value.
      const settled = value?.[0] ?? snapValue(drag.value)
      paintPosition(settled)
      setLocalValues([settled])
    },
    [paintPosition, snapValue, value]
  )

  React.useEffect(() => {
    if (!canSnap || props.dir || !rootRef.current) return
    const dir = getComputedStyle(rootRef.current).direction
    if (computedDirRef.current === dir) return
    computedDirRef.current = dir
    reversedRef.current = isVertical ? !props.inverted : (dir === 'rtl') !== Boolean(props.inverted)
    paintPosition(dragRef.current?.value ?? selectedRef.current)
  }, [canSnap, isVertical, paintPosition, props.dir, props.inverted])

  React.useLayoutEffect(() => {
    selectedRef.current = (value ?? localValues)[0]
    if (canSnap) {
      const domDir = rootRef.current?.closest('[dir]')?.getAttribute('dir')
      const rtl = (props.dir ?? domDir ?? computedDirRef.current) === 'rtl'
      reversedRef.current = isVertical ? !props.inverted : rtl !== Boolean(props.inverted)
      if (props.disabled) finishPointer(false)
      paintPosition(dragRef.current?.value ?? selectedRef.current)
      const startValue = pendingCommitRef.current
      pendingCommitRef.current = null
      if (startValue !== null && selectedRef.current !== startValue) onValueCommit?.([selectedRef.current])
    }
  }, [
    canSnap,
    finishPointer,
    isVertical,
    localValues,
    onValueCommit,
    paintPosition,
    props.dir,
    props.disabled,
    props.inverted,
    value
  ])

  const updatePointer = (clientX: number) => {
    const drag = dragRef.current
    if (!drag || drag.width <= 0) return
    const ratio = Math.min(1, Math.max(0, (clientX - drag.left) / drag.width))
    drag.value = min + (reversedRef.current ? 1 - ratio : ratio) * (max - min)
    paintPosition(drag.value)
    const next = snapValue(drag.value)
    if (next !== selectedRef.current) {
      selectedRef.current = next
      setLocalValues([next])
      onValueChange?.([next])
    }
  }

  const sliderElement = (
    <SliderPrimitive.Root
      data-slot="slider"
      data-size={size}
      defaultValue={defaultValue}
      value={canSnap ? (value ?? localValues) : value}
      step={step}
      min={min}
      max={max}
      orientation={orientation}
      onValueChange={(newValues) => {
        setLocalValues(newValues)
        onValueChange?.(newValues)
      }}
      onValueCommit={onValueCommit}
      className={cn(
        'relative flex w-full touch-none items-center select-none data-[disabled]:opacity-50 data-[orientation=vertical]:h-full data-[orientation=vertical]:min-h-44 data-[orientation=vertical]:w-auto data-[orientation=vertical]:flex-col',
        canSnap && [
          isVertical
            ? '[&_[data-slot=slider-range]]:top-0! [&_[data-slot=slider-range]]:bottom-0! [&>span:has(>[data-slot=slider-thumb])]:top-0! [&>span:has(>[data-slot=slider-thumb])]:bottom-auto!'
            : '[&_[data-slot=slider-range]]:right-0! [&_[data-slot=slider-range]]:left-0! [&>span:has(>[data-slot=slider-thumb])]:right-auto! [&>span:has(>[data-slot=slider-thumb])]:left-0!',
          '[&_[data-slot=slider-range]]:will-change-transform [&>span:has(>[data-slot=slider-thumb])]:will-change-transform',
          '[&_[data-slot=slider-range]]:transition-transform [&>span:has(>[data-slot=slider-thumb])]:transition-transform',
          '[&_[data-slot=slider-range]]:duration-150 [&>span:has(>[data-slot=slider-thumb])]:duration-150',
          'data-[dragging=true]:[&_[data-slot=slider-range]]:transition-none data-[dragging=true]:[&>span:has(>[data-slot=slider-thumb])]:transition-none',
          'motion-reduce:[&_[data-slot=slider-range]]:transition-none motion-reduce:[&>span:has(>[data-slot=slider-thumb])]:transition-none'
        ],
        !marks?.length && className
      )}
      {...props}
      ref={(node) => {
        rootRef.current = node
        if (typeof props.ref === 'function') return props.ref(node)
        if (props.ref) props.ref.current = node
      }}
      onPointerDown={(event) => {
        props.onPointerDown?.(event)
        if (!canSnap || props.disabled || event.defaultPrevented || event.button !== 0 || dragRef.current) return
        event.preventDefault()
        const rect = event.currentTarget.getBoundingClientRect()
        dragRef.current = {
          pointerId: event.pointerId,
          left: isVertical ? rect.top : rect.left,
          width: isVertical ? rect.height : rect.width,
          value: selectedRef.current,
          startValue: selectedRef.current
        }
        event.currentTarget.setPointerCapture(event.pointerId)
        event.currentTarget.setAttribute('data-dragging', 'true')
        event.currentTarget.querySelector<HTMLElement>('[data-slot="slider-thumb"]')?.focus()
        if (!(event.target as HTMLElement).closest('[data-slot="slider-thumb"]'))
          updatePointer(isVertical ? event.clientY : event.clientX)
      }}
      onPointerMove={(event) => {
        props.onPointerMove?.(event)
        if (!dragRef.current || dragRef.current.pointerId !== event.pointerId || event.defaultPrevented) return
        event.preventDefault()
        updatePointer(isVertical ? event.clientY : event.clientX)
      }}
      onPointerUp={(event) => {
        props.onPointerUp?.(event)
        if (!dragRef.current || dragRef.current.pointerId !== event.pointerId) return
        event.preventDefault()
        finishPointer(true)
        if (event.currentTarget.hasPointerCapture(event.pointerId))
          event.currentTarget.releasePointerCapture(event.pointerId)
      }}
      onLostPointerCapture={(event) => {
        finishPointer(false)
        props.onLostPointerCapture?.(event)
      }}
      onPointerCancel={(event) => {
        finishPointer(false)
        props.onPointerCancel?.(event)
      }}>
      <SliderPrimitive.Track data-slot="slider-track" className={sliderTrackVariants({ size })}>
        <SliderPrimitive.Range
          data-slot="slider-range"
          className={cn('absolute bg-primary data-[orientation=horizontal]:h-full data-[orientation=vertical]:w-full')}
        />
      </SliderPrimitive.Track>
      {localValues.map((val, index) => (
        <SliderPrimitive.Thumb
          data-slot="slider-thumb"
          key={index}
          aria-label={getThumbAriaLabel?.(index)}
          aria-valuetext={getThumbAriaValueText?.(val, index)}
          className={cn(sliderThumbVariants({ size }), showValueLabel && 'group')}>
          {showValueLabel && (
            <span data-slot="slider-value-label" className={sliderValueLabelVariants({ size })}>
              {formatValueLabel ? formatValueLabel(val) : val}
            </span>
          )}
        </SliderPrimitive.Thumb>
      ))}
    </SliderPrimitive.Root>
  )

  if (!marks?.length) {
    return sliderElement
  }

  return (
    <div
      data-slot="slider-container"
      className={cn('relative', isVertical ? 'flex h-full items-stretch' : '', className)}>
      {sliderElement}
      <div
        data-slot="slider-marks"
        className={cn('relative', isVertical ? 'ml-2 flex h-full flex-col justify-between' : 'mt-1.5 h-4 w-full')}>
        {marks.map((mark) => {
          const range = max - min
          if (range === 0) return null
          const percentage = ((mark.value - min) / range) * 100
          const transform =
            percentage <= 0 ? 'translateX(0)' : percentage >= 100 ? 'translateX(-100%)' : 'translateX(-50%)'
          return (
            <span
              key={mark.value}
              data-slot="slider-mark"
              className={sliderMarkLabelVariants({ size })}
              style={
                isVertical
                  ? { top: `${100 - percentage}%`, transform: 'translateY(-50%)' }
                  : { left: `${percentage}%`, transform }
              }>
              {mark.label}
            </span>
          )
        })}
      </div>
    </div>
  )
}

export { Slider, type SliderMark }
