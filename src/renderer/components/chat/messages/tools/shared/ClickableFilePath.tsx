import { memo, type ReactNode, useMemo } from 'react'

import type { FileLocation } from '@renderer/types/fileLocation'
import { normalizeInlineFilePath, parseInlineFileTarget } from '@renderer/utils/filePath'

import { FilePathAction, FilePathIcon, FilePathLocation, FilePathTrigger } from './FilePathAction'

export interface ClickableFilePathProps {
  path: string
  location?: FileLocation
  line?: number | null
  endLine?: number
  displayName?: string
  interactive?: boolean
  preserveWrappingPunctuation?: boolean
  onOpen?: (path: string, location?: FileLocation) => void | Promise<void>
  className?: string
  children?: ReactNode
}

export const ClickableFilePath = memo(function ClickableFilePath({
  path,
  location,
  line,
  endLine,
  displayName,
  interactive = true,
  preserveWrappingPunctuation = false,
  onOpen,
  className,
  children
}: ClickableFilePathProps) {
  const displayPath = useMemo(
    () => (preserveWrappingPunctuation ? path : normalizeInlineFilePath(path)),
    [path, preserveWrappingPunctuation]
  )
  const target = useMemo(
    () => parseInlineFileTarget(path, { preserveWrappingPunctuation }),
    [path, preserveWrappingPunctuation]
  )
  const resolvedLocation = useMemo(() => {
    if (target.location) return target.location
    if (location) return location
    if (line == null || !Number.isSafeInteger(line) || line < 1) return undefined
    return endLine != null && Number.isSafeInteger(endLine) && endLine > line ? { line, endLine } : { line }
  }, [endLine, line, location, target.location])

  const hasCustomChildren = children !== undefined && children !== null && children !== ''

  return (
    <FilePathAction path={target.path} location={resolvedLocation} interactive={interactive} onOpen={onOpen}>
      <FilePathTrigger className={className}>
        <FilePathIcon />
        {hasCustomChildren ? (
          children
        ) : (
          <>
            {displayName ?? displayPath}
            {!target.location && <FilePathLocation />}
          </>
        )}
      </FilePathTrigger>
    </FilePathAction>
  )
})
