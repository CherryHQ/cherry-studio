import type { Meta, StoryObj } from '@storybook/react'

import { genUiMeta, type GenUiStoryArgs } from './gen-ui-story'

const meta: Meta<GenUiStoryArgs<'Table'>> = {
  title: 'Gen UI/Table',
  tags: ['autodocs'],
  ...genUiMeta('Table')
}

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {
  args: {
    columns: [
      { key: 'item', label: 'Spec' },
      { key: 'a', label: 'Model A', align: 'end' },
      { key: 'b', label: 'Model B', align: 'end' }
    ],
    rows: [
      { item: 'Weight (kg)', a: 1.42, b: 1.18 },
      { item: 'Battery (h)', a: 14, b: 18 }
    ]
  }
}
