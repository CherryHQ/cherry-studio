import type { Meta, StoryObj } from '@storybook/react'

import { genUiMeta, type GenUiStoryArgs } from './gen-ui-story'

const meta: Meta<GenUiStoryArgs<'Image'>> = {
  title: 'Gen UI/Image',
  tags: ['autodocs'],
  ...genUiMeta('Image')
}

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = { args: { src: 'photos/hills.png', alt: 'Green hills under a pale sun' } }

export const Thumbnail: Story = {
  args: { src: 'photos/hills.png', alt: 'Green hills under a pale sun', aspect: 'square', size: 'thumbnail' }
}

// A picture that cannot load shows its alt text instead.
export const Unavailable: Story = {
  args: { src: 'ftp://example.com/hills.png', alt: 'Green hills under a pale sun', aspect: 'landscape' }
}
