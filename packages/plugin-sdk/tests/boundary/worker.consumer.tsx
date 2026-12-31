import { ui } from '@cherrystudio/plugin-sdk/gen-ui/worker'

export const valid = (
  <ui.Button id="review" label="Review" actionRef="open">
    <ui.Grid columns={2} widths={['content', 'fill']}>
      <ui.Icon id="icon" name="code" />
      <ui.Stack>
        <ui.Text id="title" lineClamp={2}>
          Review
        </ui.Text>
        <ui.Row align="center">
          <ui.Badge id="checks">Ready</ui.Badge>
        </ui.Row>
      </ui.Stack>
    </ui.Grid>
  </ui.Button>
)

export const invalid = {
  // @ts-expect-error React keys never grant action identity.
  actionId: <ui.Button key="run" label="Run" onClick={() => {}} />,
  // @ts-expect-error Only passive layouts get automatic IDs.
  leafId: <ui.Text>Visible</ui.Text>,
  // @ts-expect-error The click stays local or requests the approved target.
  mixedEffects: <ui.Button id="run" label="Run" actionRef="run" onClick={() => {}} />,
  // @ts-expect-error UI Workers cannot submit chat messages.
  message: <ui.Button id="run" label="Run" message="Send" />,
  // @ts-expect-error One direction per row.
  direction: <ui.Row direction="vertical" />,
  // @ts-expect-error No mixed sources of text.
  text: ui.Badge({ id: 'status', label: 'Ready', children: 'Pending' }),
  // @ts-expect-error Single-line truncation and multiline clamping conflict.
  clamp: <ui.Text id="title" text="Review" lineClamp={2} truncate />,
  // @ts-expect-error No DOM styles.
  style: <ui.Box style={{ display: 'none' }} />,
  // @ts-expect-error No raw classes.
  className: <ui.Stack className="hidden" />
}
