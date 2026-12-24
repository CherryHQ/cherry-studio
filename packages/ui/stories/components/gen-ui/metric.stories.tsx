import type { Meta, StoryObj } from '@storybook/react'

import { genUiMeta, type GenUiStoryArgs } from './gen-ui-story'

const meta: Meta<GenUiStoryArgs<'Metric'>> = {
  title: 'Gen UI/Metric',
  tags: ['autodocs'],
  ...genUiMeta('Metric')
}

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = { args: { label: 'Revenue', value: '$184,000', delta: '+12.4%', trend: 'up' } }

export const RisingCost: Story = {
  args: { label: 'Shipping costs', value: '$21,300', delta: '+9.0%', trend: 'up', tone: 'error' }
}
