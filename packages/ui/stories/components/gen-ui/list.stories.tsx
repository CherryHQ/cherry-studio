import type { Meta, StoryObj } from '@storybook/react'

import { genUiMeta, type GenUiStoryArgs } from './gen-ui-story'

const meta: Meta<GenUiStoryArgs<'List'>> = {
  title: 'Gen UI/List',
  tags: ['autodocs'],
  ...genUiMeta('List')
}

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = { args: { items: ['Compare battery life', 'Check the ports', 'Read the reviews'] } }
