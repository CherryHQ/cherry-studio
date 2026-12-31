import { definePage } from '@cherrystudio/plugin-sdk/page/react'

const { Page } = definePage<{ note: string }, void>(() => undefined)

export default function Notes() {
  return (
    <Page
      pending="Loading…"
      failed={(retry) => (
        <button type="button" onClick={retry}>
          Retry
        </button>
      )}>
      {({ data }) => <main>{data.note}</main>}
    </Page>
  )
}
