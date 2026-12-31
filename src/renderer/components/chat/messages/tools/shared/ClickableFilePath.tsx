import { memo, useMemo } from 'react'

import { normalizeInlineFilePath, parseInlineFileTarget } from '@renderer/utils/filePath'

import { FilePath } from './FilePathAction'

export interface ClickableFilePathProps {
  path: string
  line?: number | null
  endLine?: number
  displayName?: string
  interactive?: boolean
  preserveWrappingPunctuation?: boolean
}

export const ClickableFilePath = memo(function ClickableFilePath({
  path,
  line,
  endLine,
  displayName,
  interactive = true,
  preserveWrappingPunctuation = false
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
    if (line == null || !Number.isSafeInteger(line) || line < 1) return undefined
    return endLine != null && Number.isSafeInteger(endLine) && endLine > line ? { line, endLine } : { line }
  }, [endLine, line, target.location])

  return (
    <FilePath.Root path={target.path} location={resolvedLocation} interactive={interactive}>
      <FilePath.Trigger>
        <FilePath.Icon />
        {displayName ?? displayPath}
        {!target.location && <FilePath.Location />}
      </FilePath.Trigger>
      <FilePath.ContextMenu />
    </FilePath.Root>
  )
})
