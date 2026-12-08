import type { Meta, StoryObj } from '@storybook/react'

import { genUiMeta, type GenUiStoryArgs } from './gen-ui-story'

const meta: Meta<GenUiStoryArgs<'Progress'>> = {
  title: 'Gen UI/Progress',
  tags: ['autodocs'],
  ...genUiMeta('Progress')
}

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = { args: { value: 64, label: 'Upload' } }
