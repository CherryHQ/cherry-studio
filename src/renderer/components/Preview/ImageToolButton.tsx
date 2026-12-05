import { memo } from 'react'

import { Button, Tooltip } from '@cherrystudio/ui'

interface ImageToolButtonProps {
  tooltip: string
  icon: React.ReactNode
  onClick: () => void
  tabIndex?: number
}

const ImageToolButton = ({ tooltip, icon, onClick, tabIndex }: ImageToolButtonProps) => {
  return (
    <Tooltip content={tooltip} delay={500}>
      <Button className="rounded-full" onClick={onClick} size="icon" aria-label={tooltip} tabIndex={tabIndex}>
        {icon}
      </Button>
    </Tooltip>
  )
}

export default memo(ImageToolButton)
