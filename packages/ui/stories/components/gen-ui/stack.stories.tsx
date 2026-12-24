import type { Meta, StoryObj } from '@storybook/react'

import { genUiMeta, type GenUiStoryArgs } from './gen-ui-story'

const meta: Meta<GenUiStoryArgs<'Stack'>> = {
  title: 'Gen UI/Stack',
  tags: ['autodocs'],
  ...genUiMeta('Stack', (stack) => [
    { ...stack, children: ['draft', 'review', 'shipped'] },
    { id: 'draft', type: 'Badge', props: { label: 'Draft' } },
    { id: 'review', type: 'Badge', props: { label: 'In review', tone: 'info' } },
    { id: 'shipped', type: 'Badge', props: { label: 'Shipped', tone: 'success' } }
  ])
}

export default meta
type Story = StoryObj<typeof meta>

export const Vertical: Story = {}

export const Horizontal: Story = { args: { direction: 'horizontal', gap: 'sm' } }
