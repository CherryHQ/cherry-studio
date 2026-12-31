import { useState } from 'react'

import { mountView, ui } from '@cherrystudio/plugin-sdk/gen-ui/worker'

function Summary({ note }: { note: string }) {
  const [compact, setCompact] = useState(false)
  return (
    <ui.Stack gap="xs">
      <ui.Text id="note" text={note} truncate={compact} />
      <ui.Button
        id="toggle"
        variant="ghost"
        label={compact ? 'Expand' : 'Compact'}
        onClick={() => setCompact(!compact)}
      />
    </ui.Stack>
  )
}

mountView(Summary)
