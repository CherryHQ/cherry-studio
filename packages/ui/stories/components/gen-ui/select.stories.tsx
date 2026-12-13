import type { Meta, StoryObj } from '@storybook/react'

import { genUiMeta, type GenUiStoryArgs } from './gen-ui-story'

const meta: Meta<GenUiStoryArgs<'Select'>> = {
  title: 'Gen UI/Select',
  tags: ['autodocs'],
  ...genUiMeta('Select')
}

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {
  args: { name: 'budget', label: 'Budget', options: ['Under $300', '$300–$800', 'Over $800'], placeholder: 'Choose' }
}
