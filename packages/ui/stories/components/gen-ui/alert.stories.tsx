import type { Meta, StoryObj } from '@storybook/react'

import { genUiMeta, type GenUiStoryArgs } from './gen-ui-story'

const meta: Meta<GenUiStoryArgs<'Alert'>> = {
  title: 'Gen UI/Alert',
  tags: ['autodocs'],
  ...genUiMeta('Alert')
}

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = { args: { title: 'Buying tip', text: 'Education pricing saves another $100.' } }
