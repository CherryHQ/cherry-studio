import { StyledDiffView } from '@renderer/components/diff/StyledDiffView'

import type { AgentFileDiffHunk } from './AgentFileDiffView'
import { DiffStyleToggle, useDiffStyle } from './DiffStyleToggle'

export default function AgentFileDiffRenderer({ filePath, hunks }: { filePath?: string; hunks: AgentFileDiffHunk[] }) {
  const { diffStyle, toggleDiffStyle } = useDiffStyle()

  return (
    <>
      <DiffStyleToggle diffStyle={diffStyle} onToggle={toggleDiffStyle} />
      <StyledDiffView
        source={{ kind: 'hunks', filePath: filePath ?? '', hunks }}
        diffStyle={diffStyle}
        overflow="wrap"
        disableFileHeader
      />
    </>
  )
}
