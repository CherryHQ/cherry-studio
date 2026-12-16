// Original path: src/renderer/components/tags/CustomTag.tsx
import { X } from 'lucide-react'
import type { AriaAttributes, CSSProperties, FC, MouseEventHandler } from 'react'
import { memo, useMemo } from 'react'

import { Tooltip } from './tooltip'

export interface CustomTagProps extends Pick<AriaAttributes, 'aria-label' | 'aria-pressed'> {
  icon?: React.ReactNode
  children?: React.ReactNode | string
  color: string
  size?: number
  style?: CSSProperties
  tooltip?: string
  closable?: boolean
  onClose?: () => void
  onClick?: MouseEventHandler<HTMLElement>
  onContextMenu?: MouseEventHandler<HTMLElement>
  disabled?: boolean
  inactive?: boolean
  className?: string
}

const CustomTag: FC<CustomTagProps> = ({
  children,
  icon,
  color,
  size = 12,
  style,
  tooltip,
  closable = false,
  onClose,
  onClick,
  onContextMenu,
  disabled,
  inactive,
  className = '',
  'aria-label': ariaLabel,
  'aria-pressed': ariaPressed
}) => {
  const actualColor = inactive ? '#aaaaaa' : color
  const Component = onClick ? 'button' : 'div'

  const tagContent = useMemo(
    () => (
      <Component
        type={onClick ? 'button' : undefined}
        disabled={onClick ? disabled : undefined}
        aria-label={ariaLabel}
        aria-pressed={ariaPressed}
        className={`relative inline-flex items-center gap-1 rounded-full whitespace-nowrap transition-opacity duration-200 ${
          !disabled && onClick ? 'cursor-pointer hover:opacity-80' : disabled ? 'cursor-not-allowed' : 'cursor-auto'
        } ${className}`}
        style={{
          padding: `${size / 3}px ${closable ? size * 1.8 : size * 0.8}px ${size / 3}px ${size * 0.8}px`,
          color: actualColor,
          backgroundColor: actualColor + '20',
          fontSize: `${size}px`,
          lineHeight: 1,
          ...style
        }}
        onClick={disabled ? undefined : onClick}
        onContextMenu={disabled ? undefined : onContextMenu}>
        {icon && (
          <span
            className="inline-flex items-center justify-center"
            style={{ fontSize: `${size}px`, color: 'currentColor' }}>
            {icon}
          </span>
        )}
        {children}
        {closable && (
          <span
            className="absolute flex cursor-pointer items-center justify-center rounded-full transition-all duration-200 hover:bg-[#da8a8a] hover:text-white"
            style={{
              right: `${size * 0.2}px`,
              top: `${size * 0.2}px`,
              bottom: `${size * 0.2}px`,
              fontSize: `${size * 0.8}px`,
              color: actualColor,
              aspectRatio: 1
            }}
            onClick={(e) => {
              e.stopPropagation()
              onClose?.()
            }}>
            <X size={size * 0.8} />
          </span>
        )}
      </Component>
    ),
    [
      Component,
      actualColor,
      ariaLabel,
      ariaPressed,
      children,
      closable,
      disabled,
      icon,
      onClick,
      onClose,
      onContextMenu,
      size,
      style,
      className
    ]
  )

  return tooltip ? (
    <Tooltip content={tooltip} delay={300}>
      {tagContent}
    </Tooltip>
  ) : (
    tagContent
  )
}

export default memo(CustomTag)
