import { memo } from 'react'

import { Button, Tooltip } from '@cherrystudio/ui'

interface ImageToolButtonProps {
  label: string
  showTooltip?: boolean
  icon: React.ReactNode
  onClick: () => void
  tabIndex?: number
}

const ImageToolButton = ({ label, showTooltip, icon, onClick, tabIndex }: ImageToolButtonProps) => {
  const button = (
    <Button className="rounded-full" onClick={onClick} size="icon" aria-label={label} tabIndex={tabIndex}>
      {icon}
    </Button>
  )
  if (!showTooltip) return button

  return (
    <Tooltip content={label} delay={500} asChild>
      {button}
    </Tooltip>
  )
}

export default memo(ImageToolButton)
