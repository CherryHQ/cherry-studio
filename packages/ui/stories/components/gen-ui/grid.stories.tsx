import type { Meta, StoryObj } from '@storybook/react'

import { genUiMeta, type GenUiStoryArgs } from './gen-ui-story'

const meta: Meta<GenUiStoryArgs<'Grid'>> = {
  title: 'Gen UI/Grid',
  tags: ['autodocs'],
  ...genUiMeta('Grid', (grid) => [
    { ...grid, children: ['revenue', 'orders', 'refunds'] },
    { id: 'revenue', type: 'Metric', props: { label: 'Revenue', value: '$184,000' } },
    { id: 'orders', type: 'Metric', props: { label: 'Orders', value: '8,421' } },
    { id: 'refunds', type: 'Metric', props: { label: 'Refund rate', value: '1.8%' } }
  ])
}

export default meta
type Story = StoryObj<typeof meta>

export const ThreeColumns: Story = { args: { columns: 3 } }
