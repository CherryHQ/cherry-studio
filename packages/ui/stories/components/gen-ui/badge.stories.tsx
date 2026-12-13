import type { Meta, StoryObj } from '@storybook/react'

import { genUiMeta, type GenUiStoryArgs } from './gen-ui-story'

const meta: Meta<GenUiStoryArgs<'Badge'>> = {
  title: 'Gen UI/Badge',
  tags: ['autodocs'],
  ...genUiMeta('Badge')
}

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = { args: { label: 'Beta' } }
