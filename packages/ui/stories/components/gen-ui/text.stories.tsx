import type { Meta, StoryObj } from '@storybook/react'

import { genUiMeta, type GenUiStoryArgs } from './gen-ui-story'

const meta: Meta<GenUiStoryArgs<'Text'>> = {
  title: 'Gen UI/Text',
  tags: ['autodocs'],
  ...genUiMeta('Text')
}

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = { args: { text: 'Model B balances battery and weight best.' } }

export const Code: Story = { args: { text: 'B14-2026 / 16GB / 1TB', variant: 'code' } }
