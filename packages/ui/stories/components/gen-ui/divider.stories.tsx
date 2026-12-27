import type { Meta, StoryObj } from '@storybook/react'

import { genUiMeta, type GenUiStoryArgs } from './gen-ui-story'

const meta: Meta<GenUiStoryArgs<'Divider'>> = {
  title: 'Gen UI/Divider',
  tags: ['autodocs'],
  ...genUiMeta('Divider', (divider) => [
    { id: 'above', type: 'Text', props: { text: 'Above the divider' } },
    divider,
    { id: 'below', type: 'Text', props: { text: 'Below the divider' } }
  ])
}

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {}
