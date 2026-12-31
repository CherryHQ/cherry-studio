import type { Meta, StoryObj } from '@storybook/react'
import { useState } from 'react'

import {
  Button,
  Composer,
  ComposerFooter,
  ComposerHeader,
  ComposerInput,
  ComposerSubmit,
  ComposerTools
} from '@cherrystudio/ui'

const meta: Meta<typeof Composer> = {
  title: 'Components/Composites/Composer',
  component: Composer,
  parameters: {
    layout: 'padded'
  },
  tags: ['autodocs']
}

export default meta
type Story = StoryObj<typeof meta>

export const CompactSidePanel: Story = {
  render: function CompactSidePanelStory() {
    const [value, setValue] = useState('')
    return (
      <div className="w-80">
        <Composer size="sm" canSubmit={Boolean(value.trim())} onSubmit={() => setValue('')}>
          <ComposerInput
            rows={2}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder="Write a comment on this pull request..."
          />
          <ComposerFooter>
            <ComposerSubmit aria-label="Send comment" />
          </ComposerFooter>
        </Composer>
      </div>
    )
  }
}

export const InlineDock: Story = {
  render: function InlineDockStory() {
    const [value, setValue] = useState('')
    return (
      <div className="max-w-2xl">
        <Composer layout="inline" canSubmit={Boolean(value.trim())} onSubmit={() => setValue('')}>
          <ComposerInput
            rows={2}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder="Add a comment..."
          />
          <ComposerSubmit aria-label="Send comment" />
        </Composer>
      </div>
    )
  }
}

export const WithHeaderAndSecondaryAction: Story = {
  render: function WithHeaderStory() {
    const [value, setValue] = useState('')
    return (
      <div className="max-w-xl">
        <Composer size="sm" canSubmit={Boolean(value.trim())} onSubmit={() => setValue('')}>
          <ComposerHeader>Commenting on src/index.ts:12–18</ComposerHeader>
          <ComposerInput
            rows={3}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder="Write a comment..."
          />
          <ComposerFooter>
            <ComposerTools>
              <span className="text-[11px] text-muted-foreground">Cmd+Enter to send</span>
            </ComposerTools>
            <Button type="button" size="sm" variant="outline" className="h-7 text-xs">
              Close PR
            </Button>
            <ComposerSubmit>Comment</ComposerSubmit>
          </ComposerFooter>
        </Composer>
      </div>
    )
  }
}
