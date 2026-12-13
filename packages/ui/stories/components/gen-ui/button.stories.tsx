import type { Meta, StoryObj } from '@storybook/react'

import { genUiMeta, type GenUiStoryArgs } from './gen-ui-story'

const meta: Meta<GenUiStoryArgs<'Button'>> = {
  title: 'Gen UI/Button',
  tags: ['autodocs'],
  ...genUiMeta('Button', (button) => [
    { id: 'card', type: 'Card', props: { title: 'Plan a trip' }, children: ['city', 'story'] },
    { id: 'city', type: 'Input', props: { name: 'city', label: 'Destination', required: true } },
    button
  ])
}

export default meta
type Story = StoryObj<typeof meta>

// The Button stays disabled until the required Destination field has a value.
export const Default: Story = { args: { label: 'Plan my trip', message: 'Plan a weekend trip to {city}.' } }
