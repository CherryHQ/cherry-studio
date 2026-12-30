import { useState } from 'react'

import { mountView, ui } from '@cherrystudio/plugin-sdk/gen-ui/worker'

import type { ReviewSummaryProps } from '../reviewSummary'

function ReviewSummary({ items, showAll, showFailed, resetFilter, showLess, empty }: ReviewSummaryProps) {
  const [failedOnly, setFailedOnly] = useState(false)
  const multiple = items.length > 1
  const visible = multiple && failedOnly ? items.filter((item) => item.failed) : items
  const filterLabel = failedOnly ? resetFilter : showFailed
  return (
    <ui.Stack id="summary" gap="xs">
      {multiple && (
        <ui.Button
          id="filter"
          variant={failedOnly ? 'secondary' : 'ghost'}
          size="sm"
          width="content"
          label={filterLabel}
          onClick={() => setFailedOnly((value) => !value)}>
          <ui.Icon id="filter-icon" name={failedOnly ? 'cross' : 'error'} tone="muted" size="sm" />
          <ui.Text id="filter-label" variant="label" text={filterLabel} />
        </ui.Button>
      )}
      {visible.length ? (
        <ui.List id="pulls" plain preview={{ count: 4, more: showAll, less: showLess }}>
          {visible.map(({ id, label, openRef }) => (
            <ui.Button key={id} id={id} label={label} actionRef={openRef} />
          ))}
        </ui.List>
      ) : (
        <ui.Text id="empty" variant="caption" text={empty} />
      )}
    </ui.Stack>
  )
}

mountView(ReviewSummary)
