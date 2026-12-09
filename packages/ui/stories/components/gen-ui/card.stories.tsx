import type { Meta, StoryObj } from '@storybook/react'

import { genUiMeta, type GenUiStoryArgs } from './gen-ui-story'

const meta: Meta<GenUiStoryArgs<'Card'>> = {
  title: 'Gen UI/Card',
  tags: ['autodocs'],
  ...genUiMeta('Card', (card) => [
    { ...card, children: ['summary', 'progress'] },
    { id: 'summary', type: 'Text', props: { text: 'Six of eight tasks are done; the release is on track.' } },
    { id: 'progress', type: 'Progress', props: { value: 75, label: 'Sprint' } }
  ])
}

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = { args: { title: 'Weekly summary', description: 'Week of December 1' } }
