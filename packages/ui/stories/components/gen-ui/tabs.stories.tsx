import type { Meta, StoryObj } from '@storybook/react'

import { genUiMeta, type GenUiStoryArgs } from './gen-ui-story'

const meta: Meta<GenUiStoryArgs<'Tabs'>> = {
  title: 'Gen UI/Tabs',
  tags: ['autodocs'],
  ...genUiMeta('Tabs', (tabs) => [
    { ...tabs, children: ['overview', 'details'] },
    { id: 'overview', type: 'Tab', props: { label: 'Overview' }, children: ['overviewText'] },
    { id: 'overviewText', type: 'Text', props: { text: 'Model B balances battery and weight best.' } },
    { id: 'details', type: 'Tab', props: { label: 'Details' }, children: ['detailsText'] },
    { id: 'detailsText', type: 'Text', props: { text: '18 hours of battery, 1.18 kg.' } }
  ])
}

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {}
